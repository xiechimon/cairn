export const QUICK_START_PRESET_IDS = ['anthropic', 'openai-codex', 'openrouter'] as const;

export function partitionQuickStartRows<T extends { id: string }>(
  rows: readonly T[],
  inline: boolean,
  query: string,
): { quickStart: T[]; rest: T[] } {
  if (!inline || query.trim() !== '') {
    return { quickStart: [], rest: [...rows] };
  }
  const quickStart = QUICK_START_PRESET_IDS.flatMap((id) => {
    const found = rows.find((row) => row.id === id);
    return found === undefined ? [] : [found];
  });
  const quickStartIds = new Set<string>(quickStart.map((row) => row.id));
  return {
    quickStart,
    rest: rows.filter((row) => !quickStartIds.has(row.id)),
  };
}

export function showClaudeSubscriptionPrereq(claudeCodeFound: boolean | undefined): boolean {
  return claudeCodeFound === false;
}
