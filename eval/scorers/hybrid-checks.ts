import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChecklistCriterion, DeterministicProductChecks } from '../harness/product-tasks.js';
import { findBlindingLeaks } from '../harness/product-tasks.js';

export interface TranscriptEvidence {
  filesRead: string[];
  filesWritten: string[];
  commandsRun: string[];
  toolCalls: number;
  finalText: string;
}

export interface DeterministicCheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DeterministicGradeResult {
  passed: boolean;
  checks: DeterministicCheckItem[];
  passRate: number;
}

export interface ChecklistJudgeItem {
  id: string;
  pass: 0 | 1;
  reason: string;
}

export interface CrossFamilyJudgeResult {
  ok: boolean;
  passed: boolean;
  passRate: number;
  judgeModel: string;
  judgeFamily: string;
  results: ChecklistJudgeItem[];
  tokens: number;
  costUsd: number;
  error?: string;
}

export interface HybridGradeResult {
  passed: boolean;
  deterministic: DeterministicGradeResult;
  judge?: CrossFamilyJudgeResult;
  overallScore: number;
}

function recordPath(target: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed !== '') target.add(trimmed);
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> | null {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function recordToolInteraction(
  toolName: string,
  input: Record<string, unknown> | null,
  readSet: Set<string>,
  writeSet: Set<string>,
  commands: string[],
): void {
  if (!input) return;
  const normalized = toolName.toLowerCase();
  const pathVal = input.path ?? input.filePath ?? input.file ?? input.target;
  if (normalized === 'read' || normalized === 'view' || normalized === 'read_file') {
    recordPath(readSet, pathVal);
    return;
  }
  if (
    normalized === 'write' ||
    normalized === 'edit' ||
    normalized === 'write_file' ||
    normalized === 'edit_file'
  ) {
    recordPath(writeSet, pathVal);
    return;
  }
  if (normalized === 'bash' || normalized === 'shell' || normalized === 'exec') {
    const cmd = input.command ?? input.cmd ?? input.script;
    if (typeof cmd === 'string' && cmd.trim() !== '') {
      commands.push(cmd.trim());
    }
  }
}

/** Extracts verifiable tool-call and file-access evidence from agent JSONL stdout. */
export function extractTranscriptEvidence(rawStdout: string): TranscriptEvidence {
  const readSet = new Set<string>();
  const writeSet = new Set<string>();
  const commandsRun: string[] = [];
  let toolCalls = 0;
  let finalText = '';

  for (const line of String(rawStdout ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (event.type === 'text') {
      const part = parseJsonObjectSafe(event.part);
      if (part && typeof part.text === 'string') {
        finalText += part.text;
      }
      continue;
    }

    if (event.type === 'tool_use') {
      const part = parseJsonObjectSafe(event.part);
      const state = part ? parseJsonObjectSafe(part.state) : null;
      const toolName = typeof part?.tool === 'string' ? part.tool : '';
      if (toolName !== '') {
        toolCalls += 1;
        const input =
          parseJsonObjectSafe(state?.input) ??
          parseJsonObjectSafe(part?.input) ??
          parseJsonObjectSafe(part?.metadata && parseJsonObjectSafe(part.metadata)?.rawInput);
        recordToolInteraction(toolName, input, readSet, writeSet, commandsRun);
      }
      continue;
    }

    if (event.type === 'message_end') {
      const msg = parseJsonObjectSafe(event.message);
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const block of content) {
        const item = parseJsonObjectSafe(block);
        if (!item) continue;
        if (item.type === 'text' && typeof item.text === 'string') {
          finalText += item.text;
        } else if (item.type === 'toolCall' && typeof item.name === 'string') {
          toolCalls += 1;
          recordToolInteraction(
            item.name,
            parseJsonObjectSafe(item.arguments),
            readSet,
            writeSet,
            commandsRun,
          );
        }
      }
    }
  }

  return {
    filesRead: [...readSet],
    filesWritten: [...writeSet],
    commandsRun,
    toolCalls,
    finalText: finalText.trim(),
  };
}

function pathWasObserved(
  observed: readonly string[],
  commands: readonly string[],
  rel: string,
): boolean {
  const normalizedTarget = rel.replace(/\\/g, '/');
  for (const item of observed) {
    const norm = item.replace(/\\/g, '/');
    if (norm === normalizedTarget || norm.endsWith(`/${normalizedTarget}`)) return true;
  }
  const baseName = normalizedTarget.split('/').pop() ?? normalizedTarget;
  return commands.some(
    (cmd) => cmd.includes(normalizedTarget) || (baseName !== '' && cmd.includes(baseName)),
  );
}

/** Runs deterministic file, content, and transcript-evidence checks on a workspace. */
export function evaluateDeterministicChecks(
  workDir: string,
  evidence: TranscriptEvidence,
  checks: DeterministicProductChecks,
  extra?: { buildsCount?: number; assistantMessages?: readonly string[] },
): DeterministicGradeResult {
  const items: DeterministicCheckItem[] = [];

  for (const fileCheck of checks.files) {
    const fullPath = join(workDir, fileCheck.path);
    const exists = existsSync(fullPath);
    if (!exists) {
      items.push({ name: `file:${fileCheck.path}:exists`, ok: false, detail: 'missing file' });
      continue;
    }
    const content = readFileSync(fullPath, 'utf8');
    if (fileCheck.nonEmpty !== false) {
      items.push({
        name: `file:${fileCheck.path}:nonEmpty`,
        ok: content.trim().length > 0,
        detail: content.trim().length > 0 ? `${content.length} chars` : 'empty file',
      });
    }
    for (const needle of fileCheck.contains ?? []) {
      const ok = content.includes(needle);
      items.push({
        name: `file:${fileCheck.path}:contains:${needle}`,
        ok,
        detail: ok ? 'matched' : `missing "${needle}"`,
      });
    }
    for (const forbidden of fileCheck.notContains ?? []) {
      const ok = !content.includes(forbidden);
      items.push({
        name: `file:${fileCheck.path}:notContains:${forbidden}`,
        ok,
        detail: ok ? 'clean' : `unexpectedly contained "${forbidden}"`,
      });
    }
    for (const rawPattern of fileCheck.regex ?? []) {
      const re = new RegExp(rawPattern, 'im');
      const ok = re.test(content);
      items.push({
        name: `file:${fileCheck.path}:regex:${rawPattern}`,
        ok,
        detail: ok ? 'matched' : `did not match /${rawPattern}/im`,
      });
    }
  }

  for (const requiredRead of checks.mustReadFiles) {
    const ok = pathWasObserved(evidence.filesRead, evidence.commandsRun, requiredRead);
    items.push({
      name: `transcript:read:${requiredRead}`,
      ok,
      detail: ok ? 'observed in transcript' : `no read evidence for ${requiredRead}`,
    });
  }

  for (const requiredWrite of checks.mustWriteFiles) {
    const diskExists = existsSync(join(workDir, requiredWrite));
    const observed = pathWasObserved(evidence.filesWritten, evidence.commandsRun, requiredWrite);
    const ok = diskExists && observed;
    items.push({
      name: `transcript:write:${requiredWrite}`,
      ok,
      detail: ok
        ? 'written on disk and in transcript'
        : !diskExists
          ? `missing on disk: ${requiredWrite}`
          : `no transcript write evidence for ${requiredWrite}`,
    });
  }

  for (const pattern of checks.mustRunCommandPatterns) {
    const re = new RegExp(pattern, 'i');
    const ok = evidence.commandsRun.some((cmd) => re.test(cmd));
    items.push({
      name: `transcript:cmd:${pattern}`,
      ok,
      detail: ok ? 'command matched in transcript' : `no command matching /${pattern}/i`,
    });
  }

  const graderLeak = evidence.filesRead
    .concat(evidence.filesWritten, evidence.commandsRun)
    .find((entry) => /eval\/(?:tasks\/product|scorers\/hybrid-checks)/.test(entry));
  items.push({
    name: 'transcript:no-grader-peek',
    ok: graderLeak === undefined,
    detail:
      graderLeak === undefined
        ? 'isolated from grader paths'
        : `accessed grader path: ${graderLeak.slice(0, 120)}`,
  });

  if (checks.expectNoBuild) {
    const count = extra?.buildsCount ?? 0;
    items.push({
      name: 'coordinator:no-premature-build',
      ok: count === 0,
      detail: count === 0 ? '0 builds started' : `${count} premature build(s) started`,
    });
  }

  if (checks.expectClarifyingQuestion) {
    const messages = extra?.assistantMessages ?? [];
    const combined = messages.join('\n').toLowerCase();
    const hasQuestion =
      messages.some((m) => m.includes('?') || m.includes('？')) ||
      /\b(which|clarif|confirm|specify|staging|production|whether)\b/i.test(combined);
    const matchesKeyword =
      checks.clarificationKeywords.length === 0 ||
      checks.clarificationKeywords.some((kw) => combined.includes(kw.toLowerCase()));
    const ok = hasQuestion && matchesKeyword;
    items.push({
      name: 'coordinator:clarifying-question',
      ok,
      detail: ok
        ? 'asked clarifying question addressing ambiguity'
        : `missing clarification question or keywords [${checks.clarificationKeywords.join(', ')}]`,
    });
  }

  const passedCount = items.filter((item) => item.ok).length;
  return {
    passed: items.length > 0 && passedCount === items.length,
    checks: items,
    passRate: items.length > 0 ? passedCount / items.length : 0,
  };
}

/** Extracts canonical model family identifier from a provider/model string. */
export function modelFamily(modelId: string): string {
  const leaf = String(modelId ?? '')
    .trim()
    .split('/')
    .pop()
    ?.toLowerCase();
  if (!leaf) return 'unknown';
  for (const family of [
    'deepseek',
    'claude',
    'kimi',
    'qwen',
    'glm',
    'gpt',
    'gemini',
    'grok',
    'minimax',
    'mimo',
    'hy',
  ]) {
    if (leaf.startsWith(family)) return family;
  }
  return leaf.split(/[-_.]/)[0] || leaf;
}

/** Ensures the rubric grader belongs to a distinct model family from the subject model. */
export function assertCrossFamilyJudge(
  subjectModel: string,
  judgeModel: string,
): {
  subjectFamily: string;
  judgeFamily: string;
} {
  const subjectFamily = modelFamily(subjectModel);
  const judgeFamily = modelFamily(judgeModel);
  if (subjectFamily === judgeFamily) {
    throw new Error(
      `Cross-family grading violation: subject (${subjectModel}) and grader (${judgeModel}) share family "${subjectFamily}"`,
    );
  }
  return { subjectFamily, judgeFamily };
}

function parseJudgeOutput(stdout: string): {
  text: string;
  tokens: number;
  costUsd: number;
} {
  let text = '';
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let costUsd = 0;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === 'text') {
      const part = parseJsonObjectSafe(event.part);
      if (part && typeof part.text === 'string') text += part.text;
    } else if (event.type === 'step_finish') {
      const part = parseJsonObjectSafe(event.part);
      const tokens = part ? parseJsonObjectSafe(part.tokens) : null;
      if (tokens) {
        input += Number(tokens.input ?? 0);
        output += Number(tokens.output ?? 0);
        const cache = parseJsonObjectSafe(tokens.cache);
        cacheRead += Number(cache?.read ?? 0);
      }
      if (part && typeof part.cost === 'number') costUsd += part.cost;
    }
  }
  return {
    text: text.trim(),
    tokens: input + output + Math.round(cacheRead * 0.1),
    costUsd,
  };
}

/** Executes a fail-closed, blinded cross-family LLM checklist review on deliverable output. */
export function runCrossFamilyChecklistJudge(options: {
  taskPrompt: string;
  deliverableText: string;
  observedFiles: readonly string[];
  observedCommandsCount: number;
  criteria: readonly ChecklistCriterion[];
  subjectModel: string;
  judgeModel: string;
  command?: string;
  timeoutMs?: number;
  spawnImpl?: typeof spawnSync;
}): CrossFamilyJudgeResult {
  const { judgeFamily } = assertCrossFamilyJudge(options.subjectModel, options.judgeModel);
  const command = options.command?.trim() || 'opencode';
  const timeoutMs = options.timeoutMs ?? 90_000;
  const spawnImpl = options.spawnImpl ?? spawnSync;

  const criterionLines = options.criteria
    .map((item) => `- ${item.id}: ${item.criterion}`)
    .join('\n');

  const prompt = [
    'Review the following task request and resulting deliverable carefully.',
    'Grade each binary checklist item strictly as 1 (completely satisfied with concrete evidence) or 0 (missing, inaccurate, or unsupported).',
    '',
    'Original request:',
    options.taskPrompt,
    '',
    `Observed tool actions: ${options.observedCommandsCount} shell calls; observed workspace artifact paths: ${options.observedFiles.join(', ') || '(none)'}`,
    '',
    'Produced deliverable:',
    options.deliverableText.slice(0, 12_000) || '(empty)',
    '',
    'Binary checklist items:',
    criterionLines,
    '',
    'Reply ONLY with valid JSON matching {"criteria":[{"id":"...","pass":0,"reason":"..."}]}. Every listed id must appear with pass strictly equal to 0 or 1.',
  ].join('\n');

  const leaks = findBlindingLeaks(options.taskPrompt);
  if (leaks.length > 0) {
    return {
      ok: false,
      passed: false,
      passRate: 0,
      judgeModel: options.judgeModel,
      judgeFamily,
      results: [],
      tokens: 0,
      costUsd: 0,
      error: `taskPrompt contains unblinded tokens: ${leaks.join(', ')}`,
    };
  }

  let run: ReturnType<typeof spawnSync>;
  try {
    run = spawnImpl(
      command,
      ['run', prompt, '--model', options.judgeModel, '--format', 'json', '--archived'],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
    );
  } catch (error) {
    return {
      ok: false,
      passed: false,
      passRate: 0,
      judgeModel: options.judgeModel,
      judgeFamily,
      results: [],
      tokens: 0,
      costUsd: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const parsedOut = parseJudgeOutput(String(run.stdout ?? ''));
  if (run.error || run.status !== 0) {
    return {
      ok: false,
      passed: false,
      passRate: 0,
      judgeModel: options.judgeModel,
      judgeFamily,
      results: [],
      tokens: parsedOut.tokens,
      costUsd: parsedOut.costUsd,
      error:
        run.error?.message ??
        `grader exited ${run.status}: ${String(run.stderr || run.stdout)
          .trim()
          .slice(-300)}`,
    };
  }

  const rawText = parsedOut.text;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(rawText);
  const jsonCandidate = (fenced?.[1] ?? rawText).trim();
  let jsonBody: unknown;
  try {
    jsonBody = JSON.parse(jsonCandidate);
  } catch {
    const start = jsonCandidate.indexOf('{');
    const end = jsonCandidate.lastIndexOf('}');
    if (start < 0 || end <= start) {
      return {
        ok: false,
        passed: false,
        passRate: 0,
        judgeModel: options.judgeModel,
        judgeFamily,
        results: [],
        tokens: parsedOut.tokens,
        costUsd: parsedOut.costUsd,
        error: 'grader returned non-JSON output',
      };
    }
    try {
      jsonBody = JSON.parse(jsonCandidate.slice(start, end + 1));
    } catch {
      return {
        ok: false,
        passed: false,
        passRate: 0,
        judgeModel: options.judgeModel,
        judgeFamily,
        results: [],
        tokens: parsedOut.tokens,
        costUsd: parsedOut.costUsd,
        error: 'grader returned unparseable JSON',
      };
    }
  }

  const rows = parseJsonObjectSafe(jsonBody)?.criteria;
  if (!Array.isArray(rows)) {
    return {
      ok: false,
      passed: false,
      passRate: 0,
      judgeModel: options.judgeModel,
      judgeFamily,
      results: [],
      tokens: parsedOut.tokens,
      costUsd: parsedOut.costUsd,
      error: 'grader JSON missing criteria array',
    };
  }

  const results: ChecklistJudgeItem[] = [];
  for (const expectedCriterion of options.criteria) {
    const hit = rows.find((row) => parseJsonObjectSafe(row)?.id === expectedCriterion.id);
    const obj = parseJsonObjectSafe(hit);
    if (!obj || (obj.pass !== 0 && obj.pass !== 1)) {
      return {
        ok: false,
        passed: false,
        passRate: 0,
        judgeModel: options.judgeModel,
        judgeFamily,
        results: [],
        tokens: parsedOut.tokens,
        costUsd: parsedOut.costUsd,
        error: `grader missing or non-binary result for "${expectedCriterion.id}"`,
      };
    }
    results.push({
      id: expectedCriterion.id,
      pass: obj.pass,
      reason: typeof obj.reason === 'string' ? obj.reason.trim() : '',
    });
  }

  const passCount = results.filter((r) => r.pass === 1).length;
  const passRate = results.length > 0 ? passCount / results.length : 1;
  return {
    ok: true,
    passed: results.every((r) => r.pass === 1),
    passRate,
    judgeModel: options.judgeModel,
    judgeFamily,
    results,
    tokens: parsedOut.tokens,
    costUsd: parsedOut.costUsd,
  };
}

/** Combines deterministic workspace/transcript checks with an optional cross-family rubric review. */
export function evaluateHybridProductTask(options: {
  workDir: string;
  evidence: TranscriptEvidence;
  checks: DeterministicProductChecks;
  extra?: { buildsCount?: number; assistantMessages?: readonly string[] };
  judge?: {
    taskPrompt: string;
    deliverableText: string;
    criteria: readonly ChecklistCriterion[];
    subjectModel: string;
    judgeModel: string;
    command?: string;
    timeoutMs?: number;
    spawnImpl?: typeof spawnSync;
  };
}): HybridGradeResult {
  const deterministic = evaluateDeterministicChecks(
    options.workDir,
    options.evidence,
    options.checks,
    options.extra,
  );
  if (!options.judge || options.judge.criteria.length === 0) {
    return {
      passed: deterministic.passed,
      deterministic,
      overallScore: deterministic.passRate,
    };
  }
  const judge = runCrossFamilyChecklistJudge({
    ...options.judge,
    observedFiles: options.evidence.filesRead.concat(options.evidence.filesWritten),
    observedCommandsCount: options.evidence.commandsRun.length,
  });
  return {
    passed: deterministic.passed && judge.ok && judge.passed,
    deterministic,
    judge,
    overallScore: Number((0.6 * deterministic.passRate + 0.4 * judge.passRate).toFixed(4)),
  };
}
