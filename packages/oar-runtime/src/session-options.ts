import type { SessionOptions } from '@botiverse/oar';

export interface OarWorkerSessionOpenInput {
  readonly cwd: string;
  /**
   * Append-only project context forwarded from the dispatched worker event.
   * OAR workers only ever receive appended context; the base system prompt is
   * never replaced.
   */
  readonly appendSystemPrompt?: string;
}

/**
 * The worker loop's open face: the exact `SessionOptions` an OAR worker opens
 * with. Keeping the shape here makes the dispatch -> machine SSE -> daemon ->
 * runtime path carry `appendSystemPrompt` in one typed place.
 */
export function oarWorkerSessionOptions(
  input: OarWorkerSessionOpenInput,
  mcpServers: SessionOptions['mcpServers'] | undefined,
): SessionOptions {
  return {
    cwd: input.cwd,
    ...(mcpServers !== undefined && mcpServers.length > 0 ? { mcpServers } : {}),
    ...(input.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: input.appendSystemPrompt }
      : {}),
  };
}

export type OarSessionOpenInput = OarWorkerSessionOpenInput;
export { oarWorkerSessionOptions as oarSessionOptions };
