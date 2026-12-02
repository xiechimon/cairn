export const PROPOSER_MAX_CANDIDATES = 2;
export const PROPOSER_MAX_COST_USD = 0.02;
export const PROPOSER_MAX_TOKENS = 30_000;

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
    'Propose up to 2 incremental rules (delta <= 600 chars) addressing only the top failure pattern.',
  ].join('\n');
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
  maxCandidates = PROPOSER_MAX_CANDIDATES,
  maxCostUsd = PROPOSER_MAX_COST_USD,
  maxTokens = PROPOSER_MAX_TOKENS,
} = {}) {
  const role = targetRole ?? selectTargetRole(clusters, iteration);
  const prompt = buildReflectionPrompt({ basePolicy, clusters, targetRole: role });

  const raw =
    typeof reflectImpl === 'function'
      ? await reflectImpl({ prompt, basePolicy, clusters, targetRole: role, iteration })
      : defaultOfflineProposal({ basePolicy, clusters, targetRole: role });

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
