import { compactAtForModel } from '@cairn/shared';

export const COMPACTION_RESERVE_TOKENS = 16_384;
export const MIN_COMPACTION_MARGIN_TOKENS = 32_768;

export interface CompactionWindow {
  blockingAt: number;
  backgroundAt: number;
}

export function compactionWindow(contextWindow: number, modelId?: string | null): CompactionWindow {
  const blockingAt = contextWindow - COMPACTION_RESERVE_TOKENS;
  const target = compactAtForModel({ kind: 'coordinator', contextWindow, modelId });
  return {
    blockingAt,
    backgroundAt: Math.min(
      target,
      Math.max(blockingAt - MIN_COMPACTION_MARGIN_TOKENS, Math.floor(blockingAt / 2)),
    ),
  };
}
