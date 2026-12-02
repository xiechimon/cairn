import { spawnSync } from 'node:child_process';

export const PROPOSER_MAX_CANDIDATES = 2;
export const PROPOSER_MAX_COST_USD = 0.02;
export const PROPOSER_MAX_TOKENS = 30_000;
export const DEFAULT_REFLECT_MODEL = 'opencode-go/deepseek-v4.1-flash';

export function selectTargetRole(clusters = [], iteration = 0) {
  const top = clusters[0];
  if (top?.targetRole === 'coordinator' || top?.targetRole === 'runner') {
    return top.targetRole;
  }
  return iteration % 2 === 0 ? 'runner' : 'coordinator';
}

export function buildReflectionPrompt({ basePolicy, clusters, targetRole }) {
  const currentAppendix =
    targetRole === 'coordinator'
      ? (basePolicy?.coordinatorAppendix ?? '')
      : (basePolicy?.runnerAppendix ?? '');
  const clusterLines = clusters
    .slice(0, 5)
    .map(
      (c, idx) =>
        `${idx + 1}. [${c.source}/${c.category}] count=${c.count} role=${c.targetRole}: ${c.summary}`,
    )
    .join('\n');

  return [
    `Target role: ${targetRole}`,
    `Current appendix (${currentAppendix.length} chars): ${currentAppendix || '(none)'}`,
    'Sanitized failure clusters (no paths, tokens, or case IDs):',
    clusterLines || '(none)',
    'Return ONLY valid JSON matching {"candidates":[{"rationale":"...","policy":{"version":1,"coordinatorAppendix?":"...","runnerAppendix?":"..."}}]}.',
    `Propose up to 2 incremental rules (delta <= 600 chars) targeting ${targetRole === 'coordinator' ? 'coordinatorAppendix' : 'runnerAppendix'} to address the top failure pattern.`,
    'Do not include repository paths, exam case IDs, environment variable names, or self-contradictory directives.',
  ].join('\n');
}

export function parseOpencodeJsonOutput(stdout) {
  let text = '';
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let costUsd = 0;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === 'text' && typeof event?.part?.text === 'string') {
      text += event.part.text;
    } else if (event?.type === 'step_finish' && event?.part?.tokens) {
      input += Number(event.part.tokens.input ?? 0);
      output += Number(event.part.tokens.output ?? 0);
      cacheRead += Number(event.part.tokens.cache?.read ?? 0);
      costUsd += Number(event.part.cost ?? 0);
    }
  }
  const freshTokens = input + output;
  const billedEquivalent = freshTokens + Math.round(cacheRead * 0.1);
  return {
    text: text.trim(),
    freshTokens,
    cacheReadTokens: cacheRead,
    tokens: billedEquivalent,
    costUsd,
  };
}

export function extractReflectionJson(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) throw new Error('reflection returned empty output');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidateText = (fenced ? fenced[1] : trimmed).trim();
  let parsed;
  try {
    parsed = JSON.parse(candidateText);
  } catch {
    const start = candidateText.indexOf('{');
    const end = candidateText.lastIndexOf('}');
    if (start < 0 || end <= start) {
      throw new Error('reflection output is not valid JSON');
    }
    parsed = JSON.parse(candidateText.slice(start, end + 1));
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.candidates)) {
    throw new Error('reflection JSON missing candidates array');
  }
  return parsed.candidates;
}

export function createOpencodeReflector({
  command = process.env.EVAL_REFLECT_CLI?.trim() || 'opencode',
  model = process.env.EVAL_REFLECT_MODEL?.trim() || DEFAULT_REFLECT_MODEL,
  timeoutMs = 90_000,
  spawnImpl = spawnSync,
} = {}) {
  return async ({ prompt }) => {
    let totalCostUsd = 0;
    let totalTokens = 0;
    let currentPrompt = prompt;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = spawnImpl(
        command,
        ['run', currentPrompt, '--model', model, '--format', 'json', '--archived'],
        { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      );
      if (res.error) throw res.error;
      const parsed = parseOpencodeJsonOutput(res.stdout);
      totalCostUsd += parsed.costUsd;
      totalTokens += parsed.tokens;
      if (res.status !== 0) {
        throw new Error(
          `reflection CLI exited ${res.status}: ${String(res.stderr || res.stdout)
            .trim()
            .slice(-400)}`,
        );
      }
      try {
        const candidates = extractReflectionJson(parsed.text);
        return { costUsd: totalCostUsd, tokens: totalTokens, candidates };
      } catch (error) {
        lastError = error;
        currentPrompt = `${prompt}\n\nYour previous reply could not be parsed (${error instanceof Error ? error.message : String(error)}). Output ONLY a raw JSON object with a "candidates" array.`;
      }
    }
    throw lastError ?? new Error('reflection failed to produce valid JSON');
  };
}

function defaultOfflineProposal({ basePolicy, clusters, targetRole }) {
  const top = clusters.find((c) => c.targetRole === targetRole) ?? clusters[0];
  if (!top) {
    return { costUsd: 0, tokens: 0, candidates: [] };
  }
  const addition =
    targetRole === 'coordinator'
      ? 'Check relevant memory rules before dispatching and clarify missing repository constraints once before starting execution.'
      : 'Verify workspace setup and run the targeted test suite before reporting completion.';
  const field = targetRole === 'coordinator' ? 'coordinatorAppendix' : 'runnerAppendix';
  const prev = basePolicy?.[field]?.trim() ?? '';
  const nextText = prev === '' ? addition : `${prev}\n${addition}`;
  return {
    costUsd: 0,
    tokens: 0,
    candidates: [
      {
        rationale: `Address ${top.category} (${top.count}x)`,
        policy: {
          version: 1,
          ...(basePolicy?.coordinatorAppendix !== undefined
            ? { coordinatorAppendix: basePolicy.coordinatorAppendix }
            : {}),
          ...(basePolicy?.runnerAppendix !== undefined
            ? { runnerAppendix: basePolicy.runnerAppendix }
            : {}),
          [field]: nextText,
        },
      },
    ],
  };
}

export async function proposeCandidates({
  basePolicy = { version: 1 },
  clusters = [],
  iteration = 0,
  targetRole,
  reflectImpl,
  allowOfflineFallback = false,
  maxCandidates = PROPOSER_MAX_CANDIDATES,
  maxCostUsd = PROPOSER_MAX_COST_USD,
  maxTokens = PROPOSER_MAX_TOKENS,
} = {}) {
  const role = targetRole ?? selectTargetRole(clusters, iteration);
  const prompt = buildReflectionPrompt({ basePolicy, clusters, targetRole: role });

  const reflector =
    typeof reflectImpl === 'function'
      ? reflectImpl
      : allowOfflineFallback
        ? ({ basePolicy: bp, clusters: cl, targetRole: r }) =>
            defaultOfflineProposal({ basePolicy: bp, clusters: cl, targetRole: r })
        : createOpencodeReflector();

  const raw = await reflector({ prompt, basePolicy, clusters, targetRole: role, iteration });

  const costUsd = Number(raw?.costUsd ?? 0);
  const tokens = Number(raw?.tokens ?? 0);
  if (costUsd > maxCostUsd) {
    throw new Error(`proposer cost $${costUsd.toFixed(4)} exceeds cap $${maxCostUsd}`);
  }
  if (tokens > maxTokens) {
    throw new Error(`proposer tokens ${tokens} exceeds cap ${maxTokens}`);
  }

  const candidates = Array.isArray(raw?.candidates) ? raw.candidates.slice(0, maxCandidates) : [];
  return {
    targetRole: role,
    prompt,
    costUsd,
    tokens,
    candidates,
  };
}
