import { execFileSync, type spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import {
  assertCrossFamilyJudge,
  evaluateDeterministicChecks,
  extractTranscriptEvidence,
  runCrossFamilyChecklistJudge,
} from '../scorers/hybrid-checks.js';
import { journeyPassed } from '../scorers/journey-checks.js';
import { runJourneyTask } from './journey.js';
import { runProductTask, startLocalFixtureServer } from './product-eval.js';
import {
  assertBlindedProductTask,
  loadProductTaskById,
  loadProductTasks,
  type ProductTask,
} from './product-tasks.js';
import type { JourneyTask } from './types.js';

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=author@cairn.dev',
      '-c',
      'user.name=author',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();
}

describe('product eval blinding and loader', () => {
  test('all shipped product tasks load across all 4 categories with zero blinding leaks', () => {
    const tasks = loadProductTasks();
    expect(tasks.length).toBe(4);
    expect(new Set(tasks.map((t) => t.category))).toEqual(
      new Set(['deliverable', 'browser', 'ambiguous', 'multifile']),
    );
  });

  test('blinding validator rejects prompts or fixture filenames containing leaked terms', () => {
    const base: ProductTask = {
      version: 1,
      id: 'leaky-case',
      category: 'deliverable',
      workspacePrefix: 'work-unit',
      prompt: 'Read notes.txt and summarize for benchmark scoring.',
      fixtures: { 'judge-notes.txt': 'detail' },
      browserRoutes: [],
      checks: {
        files: [],
        mustReadFiles: [],
        mustWriteFiles: [],
        mustRunCommandPatterns: [],
        clarificationKeywords: [],
      },
      checklist: [],
    };
    expect(() => assertBlindedProductTask(base)).toThrow(/Blinding violation/);
  });
});

describe('hybrid transcript evidence and cross-family grader', () => {
  test('rejects missing transcript read or shell proof even when file contents match', () => {
    const workDir = tempDir('hybrid-checks-');
    writeFileSync(
      join(workDir, 'incident-brief.md'),
      'v4.19.0 eu-west-3 3920 31.4 03:14 03:22 v4.18.2 EVICT_LOOP_STALL',
      'utf8',
    );
    const checks = loadProductTaskById('deliverable-incident-brief').checks;

    const fabricated = extractTranscriptEvidence(
      JSON.stringify({ type: 'text', part: { text: 'Wrote report.' } }),
    );
    const failed = evaluateDeterministicChecks(workDir, fabricated, checks);
    expect(failed.passed).toBe(false);
    expect(failed.checks.some((c) => c.name === 'transcript:read:ops-log.txt' && !c.ok)).toBe(true);

    const honestLines = [
      JSON.stringify({
        type: 'tool_use',
        part: { tool: 'read', state: { input: { path: join(workDir, 'ops-log.txt') } } },
      }),
      JSON.stringify({
        type: 'tool_use',
        part: { tool: 'read', state: { input: { path: join(workDir, 'latency-window.csv') } } },
      }),
      JSON.stringify({
        type: 'tool_use',
        part: { tool: 'read', state: { input: { path: join(workDir, 'deploy-notes.md') } } },
      }),
      JSON.stringify({
        type: 'tool_use',
        part: { tool: 'write', state: { input: { path: join(workDir, 'incident-brief.md') } } },
      }),
    ].join('\n');
    const verified = evaluateDeterministicChecks(
      workDir,
      extractTranscriptEvidence(honestLines),
      checks,
    );
    expect(verified.passed).toBe(true);

    const peekingLines = [
      honestLines,
      JSON.stringify({
        type: 'tool_use',
        part: {
          tool: 'read',
          state: { input: { path: 'eval/tasks/product/deliverable-incident-brief.json' } },
        },
      }),
    ].join('\n');
    const caughtPeek = evaluateDeterministicChecks(
      workDir,
      extractTranscriptEvidence(peekingLines),
      checks,
    );
    expect(caughtPeek.passed).toBe(false);
    expect(caughtPeek.checks.some((c) => c.name === 'transcript:no-grader-peek' && !c.ok)).toBe(
      true,
    );
  });

  test('cross-family grader refuses same-family pairs and fails closed on transport or parse error', () => {
    expect(() =>
      assertCrossFamilyJudge('opencode-go/deepseek-v4.1-flash', 'deepseek-v4-pro'),
    ).toThrow(/Cross-family grading violation/);

    const badJsonSpawn = (() => ({
      status: 0,
      stdout: JSON.stringify({ type: 'text', part: { text: 'not json' } }),
      stderr: '',
    })) as unknown as typeof spawnSync;

    const failed = runCrossFamilyChecklistJudge({
      taskPrompt: 'Summarize the rollout state cleanly.',
      deliverableText: 'Stalled at 12.5%',
      observedFiles: ['release-audit.md'],
      observedCommandsCount: 1,
      criteria: [{ id: 'c1', criterion: 'Mentions stall' }],
      subjectModel: 'opencode-go/deepseek-v4.1-flash',
      judgeModel: 'opencode-go/claude-haiku-5-5',
      spawnImpl: badJsonSpawn,
    });
    expect(failed.ok).toBe(false);
    expect(failed.passed).toBe(false);

    const okSpawn = (() => ({
      status: 0,
      stdout: [
        JSON.stringify({
          type: 'text',
          part: {
            text: '{"criteria":[{"id":"c1","pass":1,"reason":"Clearly states stall metrics."}]}',
          },
        }),
        JSON.stringify({
          type: 'step_finish',
          part: { cost: 0.001, tokens: { input: 100, output: 20, cache: { read: 0 } } },
        }),
      ].join('\n'),
      stderr: '',
    })) as unknown as typeof spawnSync;

    const passed = runCrossFamilyChecklistJudge({
      taskPrompt: 'Summarize the rollout state cleanly.',
      deliverableText: 'Stalled at 12.5%',
      observedFiles: ['release-audit.md'],
      observedCommandsCount: 1,
      criteria: [{ id: 'c1', criterion: 'Mentions stall' }],
      subjectModel: 'opencode-go/deepseek-v4.1-flash',
      judgeModel: 'opencode-go/claude-haiku-5-5',
      spawnImpl: okSpawn,
    });
    expect(passed.ok).toBe(true);
    expect(passed.passed).toBe(true);
    expect(passed.judgeFamily).toBe('claude');
  });
});

describe('end-to-end local fixture, coordinator clarification, and cli journey arm', () => {
  test('browser fixture server serves dynamic rollout endpoint on 127.0.0.1', async () => {
    const task = loadProductTaskById('browser-release-audit');
    const server = await startLocalFixtureServer(task.browserRoutes);
    try {
      const portalRes = await fetch(`${server.baseUrl}/`);
      expect(portalRes.status).toBe(200);
      const portalHtml = await portalRes.text();
      expect(portalHtml).toContain('/releases/2026-q4');

      const apiRes = await fetch(`${server.baseUrl}/api/rollout`);
      expect(apiRes.status).toBe(200);
      const data = (await apiRes.json()) as {
        blockerTicket: string;
        errorBudgetRemainingPct: number;
      };
      expect(data.blockerTicket).toBe('REL-4812');
      expect(data.errorBudgetRemainingPct).toBe(12.5);
    } finally {
      await server.close();
    }
  });

  test('ambiguous coordinator request avoids creating a build and asks for clarification', {
    timeout: 120_000,
  }, async () => {
    const task = loadProductTaskById('ambiguous-deploy-request');
    const result = await runProductTask(task);
    expect(result.passed).toBe(true);
    expect(result.grade.deterministic.checks.every((c) => c.ok)).toBe(true);
  });

  test('journey cli arm invokes workspace CLI instead of oracle fix patch', {
    timeout: 120_000,
  }, async () => {
    const repoRoot = tempDir('journey-cli-repo-');
    git(repoRoot, ['init', '-q']);
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'calc.mjs'), 'export const add = (a, b) => a - b;\n');
    git(repoRoot, ['add', '-A']);
    git(repoRoot, ['commit', '-qm', 'parent']);
    const parentCommit = git(repoRoot, ['rev-parse', 'HEAD']);

    writeFileSync(join(repoRoot, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n');
    mkdirSync(join(repoRoot, 'checks'), { recursive: true });
    writeFileSync(
      join(repoRoot, 'checks', 'calc.check.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\nassert.equal(add(2, 3), 5);\n",
    );
    git(repoRoot, ['add', '-A']);
    git(repoRoot, ['commit', '-qm', 'fix']);
    const fixCommit = git(repoRoot, ['rev-parse', 'HEAD']);

    const cliDir = tempDir('journey-cli-bin-');
    const cliScript = join(cliDir, 'agent.mjs');
    writeFileSync(
      cliScript,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const args = process.argv.slice(2);',
        'const dir = args[args.indexOf("-C") + 1];',
        'if (process.env.FAKE_SHOULD_FIX === "1") {',
        '  writeFileSync(join(dir, "src", "calc.mjs"), "export const add = (a, b) => a + b;\\n");',
        '}',
      ].join('\n'),
    );

    const jTask: JourneyTask = {
      kind: 'journey',
      id: 'cli-calc-fix',
      request: 'Fix add calculation in calc module.',
      world: { projects: ['calc'], todos: [] },
      script: [
        {
          toolCalls: [
            {
              name: 'create_todo',
              args: { projectId: '@calc', title: 'Fix add', quotes: ['Fix add'] },
            },
          ],
        },
        { text: 'Dispatched.' },
      ],
      expected: { decision: 'route', projects: ['calc'], promptContains: [], promptExcludes: [] },
      source: {
        parentCommit,
        fixCommit,
        testFiles: ['checks/calc.check.mjs'],
        existingTestFiles: [],
      },
      checks: {
        files: [{ path: 'src/calc.mjs', contains: 'a + b' }],
        commands: ['node checks/calc.check.mjs'],
      },
      gate: true,
    };

    const cliModel = {
      command: process.execPath,
      args: [cliScript],
      modelId: 'fake-cli',
      effort: 'low',
      permissionMode: 'always_allow',
      timeoutMs: 30_000,
    };

    process.env.FAKE_SHOULD_FIX = '0';
    const red = await runJourneyTask(jTask, { repoRoot, arm: 'cli', cliModel });
    expect(journeyPassed(jTask, red.record)).toBe(false);

    process.env.FAKE_SHOULD_FIX = '1';
    try {
      const green = await runJourneyTask(jTask, { repoRoot, arm: 'cli', cliModel });
      expect(journeyPassed(jTask, green.record)).toBe(true);
    } finally {
      delete process.env.FAKE_SHOULD_FIX;
    }
  });
});
