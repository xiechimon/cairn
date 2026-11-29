import { NOTICE_WRAP_CLS } from '../chief/chief-outage-banner.js';
import { NOTICE_ROW_TEXT_CLS, NoticeLine } from '../components/chat/notice-line.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { formatRetryClock, formatRetryWhen, quotaResumePhrase } from './retry-copy.js';

export interface QuotaNoticeInfo {
  lane: string;
  kind: 'quota' | 'capacity';
  kindText: string;
  modelId?: string | null;
  count: number;
  probe: string;
  probeAt: number;
}

export function quotaNoticeInfo(
  todos: readonly TodoRecord[],
  archivedProjectIds: ReadonlySet<string> = new Set(),
): QuotaNoticeInfo[] | null {
  const groups = new Map<string, QuotaNoticeInfo>();
  for (const todo of todos) {
    const quota = todo.quotaWait;
    if (quota == null) continue;
    if (todo.projectId != null && archivedProjectIds.has(todo.projectId)) continue;
    const lane = quota.label ?? quota.providerId;
    const key = `${lane}|${quota.kind}`;
    const kindText = quota.kind === 'quota' ? '额度空' : '限流';
    const probe = formatRetryClock(quota.probeAt);
    const previous = groups.get(key);
    if (previous === undefined) {
      groups.set(key, {
        lane,
        kind: quota.kind,
        kindText,
        modelId: quota.modelId ?? null,
        count: 1,
        probe,
        probeAt: quota.probeAt,
      });
      continue;
    }
    previous.count += 1;
    if (previous.modelId !== (quota.modelId ?? null)) previous.modelId = null;
    if (quota.probeAt < previous.probeAt) {
      previous.probeAt = quota.probeAt;
      previous.probe = probe;
    }
  }
  return groups.size === 0 ? null : [...groups.values()];
}

export function QuotaNotice({ infos }: { infos: QuotaNoticeInfo[] }) {
  const { t } = useI18n();
  const single = infos.length === 1 ? infos[0] : null;
  const totalCount = infos.reduce((sum, item) => sum + item.count, 0);
  const earliest = infos.reduce((min, item) => (item.probeAt < min.probeAt ? item : min)).probeAt;
  const label =
    single != null
      ? `${t('{lane} {kind}，{count} 个任务挂起等额度', {
          lane: single.lane,
          kind: t(single.kindText),
          count: single.count,
        })} · ${t('{time} 恢复', { time: formatRetryWhen(single.probeAt) })}`
      : `${t('{count} 个任务因额度/限流挂起', { count: totalCount })} · ${t(
          '最早 {probe} 恢复后自动继续',
          { probe: formatRetryWhen(earliest) },
        )}`;
  const singlePhrase =
    single != null ? quotaResumePhrase(single.kind, single.probeAt, single.modelId ?? null) : null;
  const info =
    singlePhrase != null
      ? t(singlePhrase.key, singlePhrase.params)
      : infos
          .map(
            (item) =>
              `${t('{lane} {kind}，{count} 个任务挂起等额度', {
                lane: item.lane,
                kind: t(item.kindText),
                count: item.count,
              })} · ${t('{time} 恢复', { time: formatRetryWhen(item.probeAt) })}`,
          )
          .join('; ');
  return (
    <div data-quota-banner="" className={NOTICE_WRAP_CLS}>
      <NoticeLine
        layout="plain"
        tone="waiting"
        waiting
        contentClassName={NOTICE_ROW_TEXT_CLS}
        label={label}
        info={info}
      />
    </div>
  );
}
