export interface OarDiffLineAnnotation {
  id: string;
  path: string;
  side: 'old' | 'new';
  line: number;
  lineText: string;
  comment: string;
  resolved?: boolean;
  createdAt: number;
}

export interface OarDiffFailureContext {
  kind: 'pre-commit' | 'pr-ci';
  title: string;
  logs: string;
  stagedDiff?: string;
}

/**
 * Format unresolved multi-file diff line annotations into a single structured
 * anchored rework prompt for `Send to agent`.
 */
export function formatDiffAnnotationsPrompt(annotations: readonly OarDiffLineAnnotation[]): string {
  const unresolved = annotations.filter((item) => !item.resolved && item.comment.trim() !== '');
  if (unresolved.length === 0) return '';

  const grouped = new Map<string, OarDiffLineAnnotation[]>();
  for (const item of unresolved) {
    const list = grouped.get(item.path) ?? [];
    list.push(item);
    grouped.set(item.path, list);
  }

  const sections: string[] = [
    'Please address the following diff review annotations and update the code accordingly:',
  ];

  for (const [path, items] of grouped) {
    const sorted = [...items].sort((a, b) => a.line - b.line);
    sections.push(`\n### ${path}`);
    for (const item of sorted) {
      const anchor = `${path}:${item.line} (${item.side})`;
      const snippet = item.lineText.trim();
      sections.push(`- **${anchor}**${snippet ? ` \`${snippet}\`` : ''}: ${item.comment.trim()}`);
    }
  }

  return sections.join('\n');
}

/**
 * Format a failed pre-commit hook or PR CI check into a one-click `Fix with AI`
 * prompt without bypassing hooks (no `--no-verify`).
 */
export function formatFixWithAiPrompt(failure: OarDiffFailureContext): string {
  const header =
    failure.kind === 'pre-commit'
      ? `Pre-commit hook failed (${failure.title}). Fix the root cause without bypassing hooks (never use --no-verify) and re-run the check.`
      : `PR CI check failed (${failure.title}). Fix the root cause and verify the failing check passes.`;

  const parts = [header, '', 'Failure logs:', '```', failure.logs.trim(), '```'];
  if (failure.stagedDiff && failure.stagedDiff.trim() !== '') {
    parts.push('', 'Relevant diff:', '```diff', failure.stagedDiff.trim(), '```');
  }
  return parts.join('\n');
}
