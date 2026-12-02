import { NOTICE_WRAP_CLS } from '../chief/chief-outage-banner.js';
import { NOTICE_ROW_TEXT_CLS, NoticeLine } from '../components/chat/notice-line.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { formatRetryClock, formatRetryWhen } from './retry-copy.js';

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
    const kindText = quota.kind === 'quota' ? '额度用完' : '已限流';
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
      ? `${single.lane} ${t(single.kindText)} · ${t('{count} 个任务 · {time} 恢复', {
          count: single.count,
          time: formatRetryWhen(single.probeAt),
        })}`
      : `${t('{count} 个任务额度用完', { count: totalCount })} · ${t('最早 {probe} 恢复', {
          probe: formatRetryWhen(earliest),
        })}`;
  const info =
    single != null
      ? label
      : infos
          .map(
            (item) =>
              `${item.lane} ${t(item.kindText)} · ${t('{count} 个任务 · {time} 恢复', {
                count: item.count,
                time: formatRetryWhen(item.probeAt),
              })}`,
          )
          .join('; ');
  return (
    <div data-quota-banner="" className={NOTICE_WRAP_CLS}>
      <NoticeLine
        layout="separator"
        tone="waiting"
        waiting
        contentClassName={NOTICE_ROW_TEXT_CLS}
        label={label}
        info={info}
      />
    </div>
  );
}
