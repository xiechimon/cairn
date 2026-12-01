import { BRIEF_MARKER_BEGIN, BRIEF_MARKER_END } from './brief-markers.js';

export { BRIEF_MARKER_BEGIN, BRIEF_MARKER_END };

export const BRIEF_BACKEND_IDS = ['pi', 'claude-code', 'devin', 'antigravity'] as const;
export type BriefBackendId = (typeof BRIEF_BACKEND_IDS)[number];

export const BRIEF_CANDIDATES: Record<BriefBackendId, readonly string[]> = {
  pi: ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'],
  'claude-code': ['CLAUDE.md'],
  devin: ['AGENTS.md', 'AGENTS.MD'],
  antigravity: ['AGENTS.md', 'AGENTS.MD', 'GEMINI.md'],
};

export const BRIEF_RECONCILE_FILENAMES: readonly string[] = [
  ...new Set(BRIEF_BACKEND_IDS.flatMap((backend) => BRIEF_CANDIDATES[backend])),
];
