import { type Locale, uiText } from '@cairn/shared';
import { type FetchLike, githubCompareStatus, isFullSha } from '../lib/github.js';
import type { AnonReadBudget } from './ci-anon-budget.js';

export const CI_MISSING_COMPARE_RECHECK_MS = 600_000;

interface CompareEntry {
  status: string;
  at: number;
  failures: number;
}

export interface CompareRead {
  status: string;
  failures: number;
}

export class MergedCompareCache {
  private readonly byPr = new Map<string, Map<string, CompareEntry>>();

  constructor(
    private readonly githubFetch: FetchLike,
    private readonly budget: AnonReadBudget,
  ) {}

  async read(
    prKey: string,
    target: { owner: string; repo: string },
    token: string | null,
    checkpoint: string,
    headSha: string,
    now: number,
  ): Promise<CompareRead | 'skipped'> {
    const pairs = this.byPr.get(prKey) ?? new Map<string, CompareEntry>();
    this.byPr.set(prKey, pairs);
    const cmpKey = `${checkpoint}...${headSha}`;
    const cached = pairs.get(cmpKey);
    const stale =
      cached === undefined ||
      ((cached.status === 'missing' || cached.status === 'unreadable') &&
        now - cached.at >= CI_MISSING_COMPARE_RECHECK_MS);
    if (!stale) return { status: cached.status, failures: cached.failures };
    const sendsRequest = isFullSha(checkpoint) && isFullSha(headSha);
    if (token === null && sendsRequest && !this.budget.take(now)) return 'skipped';
    const status =
      (await githubCompareStatus(
        this.githubFetch,
        token,
        target.owner,
        target.repo,
        checkpoint,
        headSha,
      )) ?? 'unreadable';
    const failures = status === 'unreadable' ? (cached?.failures ?? 0) + 1 : 0;
    pairs.set(cmpKey, { status, at: now, failures });
    return { status, failures };
  }

  retain(prKeys: ReadonlySet<string>): void {
    for (const k of this.byPr.keys()) if (!prKeys.has(k)) this.byPr.delete(k);
  }
}

export function mergedCheckpointHint(
  prNumber: number,
  status: string,
  checkpoint: string,
  headSha: string,
  locale: Locale = 'zh',
): string {
  const head = headSha.slice(0, 7);
  const cp = checkpoint.slice(0, 7);
  if (status === 'unreadable')
    return uiText(locale, 'http.ci.compare_unreadable', { pr: prNumber, commit: cp });
  if (status === 'missing')
    return uiText(locale, 'http.ci.compare_missing', { pr: prNumber, head, commit: cp });
  if (status === 'invalid') return uiText(locale, 'http.ci.compare_invalid', { pr: prNumber });
  return uiText(locale, 'http.ci.compare_diverged', { pr: prNumber, head, commit: cp });
}
