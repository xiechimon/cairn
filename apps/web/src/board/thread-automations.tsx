import type { ScheduleRecord } from '@cairn/shared';
import { cn } from 'cn';
import { Pause, Timer, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApiMutations, useSchedules } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { ToggleSwitch } from '../components/toggle-switch.js';
import { Button } from '../components/ui/button.js';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../components/ui/popover.js';
import { toastSuccess } from '../components/ui/toaster.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { describeError } from '../lib/error-copy.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { schedulePauseReason } from '../schedules/schedule-model.js';
import {
  automationCadence,
  automationFinished,
  automationLastRunAge,
  automationNextRun,
  automationsForThread,
} from './thread-automation-model.js';

export function ThreadAutomations({ todo, now }: { todo: TodoRecord; now: number }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const schedules = useSchedules(live);
  const mutations = useApiMutations(teamId);
  if (!live) return null;
  const own = automationsForThread(schedules.data ?? [], todo.id);
  if (schedules.isError && own.length === 0) {
    return (
      <IconTooltip
        label={t('重试加载定时')}
        trigger={
          <Button
            variant="ghost"
            size="icon-xs"
            className="-my-0.5"
            data-testid="automation-load-error"
            disabled={schedules.isFetching}
            onClick={() => void schedules.refetch()}
          />
        }
      >
        <TriangleAlert />
      </IconTooltip>
    );
  }
  if (schedules.data === undefined) {
    return (
      <IconTooltip
        label={t('定时加载中…')}
        trigger={
          <Button
            variant="ghost"
            size="icon-xs"
            className="size-5"
            disabled
            data-testid="automation-loading"
          />
        }
      >
        <Timer />
      </IconTooltip>
    );
  }
  if (own.length === 0) return null;
  return (
    <ThreadAutomationBadge
      key={todo.id}
      schedules={own}
      now={now}
      liveClock
      allowEnable={todo.archivedAt == null && todo.phase !== 'closed'}
      loadFailed={schedules.isError}
      onRetry={() => void schedules.refetch()}
      onEnabled={async (id, enabled) => {
        await mutations.patchSchedule.mutateAsync({ id, body: { enabled } });
      }}
      onDelete={async (id) => {
        await mutations.deleteSchedule.mutateAsync(id);
      }}
    />
  );
}

export interface ThreadAutomationBadgeProps {
  schedules: readonly ScheduleRecord[];
  now: number;
  liveClock?: boolean;
  allowEnable?: boolean;
  loadFailed?: boolean;
  onRetry?: () => void;
  onEnabled: (id: string, enabled: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  defaultOpen?: boolean;
}

export function ThreadAutomationBadge({
  schedules,
  now,
  liveClock = false,
  allowEnable = true,
  loadFailed = false,
  onRetry,
  onEnabled,
  onDelete,
  defaultOpen = false,
}: ThreadAutomationBadgeProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const [clockNow, setClockNow] = useState(now);
  useEffect(() => {
    if (!liveClock || !open) return;
    const refresh = () => setClockNow(Date.now());
    refresh();
    const interval = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(interval);
  }, [liveClock, open]);
  const displayNow = liveClock ? clockNow : now;
  const muted = schedules.every((schedule) => !schedule.enabled || automationFinished(schedule));
  if (schedules.length === 0) return null;
  const Icon = muted ? Pause : Timer;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="secondary"
            size="xs"
            data-testid="automation-badge"
            aria-label={t('{n} 个定时', { n: schedules.length })}
            className={cn(
              'h-5 gap-1 rounded-full px-1.5 text-caption font-normal tabular-nums',
              muted && 'text-content-tertiary',
            )}
          />
        }
      >
        <Icon data-icon="inline-start" />
        <span>{schedules.length}</span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={12}
        data-testid="automation-popover"
        className="max-h-120 w-80 max-w-(--available-width) overflow-y-auto p-3"
      >
        <PopoverTitle className="sr-only">{t('定时')}</PopoverTitle>
        {loadFailed && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 text-meta text-destructive"
          >
            <span>{t('定时未能刷新')}</span>
            <Button variant="outline" size="xs" onClick={onRetry}>
              {t('重试')}
            </Button>
          </div>
        )}
        {schedules.map((schedule) => (
          <AutomationItem
            key={schedule.id}
            schedule={schedule}
            now={displayNow}
            allowEnable={allowEnable}
            onEnabled={onEnabled}
            onDelete={onDelete}
          />
        ))}
      </PopoverContent>
    </Popover>
  );
}

function AutomationItem({
  schedule,
  now,
  allowEnable,
  onEnabled,
  onDelete,
}: {
  schedule: ScheduleRecord;
  now: number;
  allowEnable: boolean;
  onEnabled: ThreadAutomationBadgeProps['onEnabled'];
  onDelete: ThreadAutomationBadgeProps['onDelete'];
}) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<{ text: string; detail?: string } | null>(null);
  const finished = automationFinished(schedule);
  const change = async (action: () => Promise<void>) => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await action();
    } catch (failure) {
      setError({
        text: describeError(failure, t, { serverText: false }) ?? t('定时更新失败，请重试。'),
        ...(failure instanceof Error ? { detail: failure.message } : {}),
      });
    } finally {
      setBusy(false);
    }
  };
  const lastRun =
    schedule.lastRunAt === null
      ? null
      : t('上次运行 {age}', { age: automationLastRunAge(schedule.lastRunAt, now, locale) });
  const timing = finished
    ? [lastRun, t('没有下一次')]
    : schedule.enabled
      ? [
          schedule.nextRunAt === null
            ? t(
                schedule.kind === 'event' || schedule.kind === 'webhook'
                  ? '等待触发'
                  : '没有下一次',
              )
            : automationNextRun(schedule.nextRunAt, now, t),
          lastRun,
        ]
      : [schedule.pausedReason === null ? t('已暂停') : t('已自动暂停'), lastRun];
  return (
    <section
      className="flex min-w-0 flex-col gap-2.5 not-first:border-t not-first:border-border not-first:pt-3"
      aria-label={automationCadence(schedule, locale, t)}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3
            data-testid="automation-cadence"
            className="m-0 break-words text-ui font-medium text-foreground"
          >
            {automationCadence(schedule, locale, t)}
          </h3>
          <p className="m-0 mt-0.5 text-meta text-content-tertiary">
            {timing.filter((part) => part !== null).join(' · ')}
          </p>
          <p className="m-0 mt-0.5 text-caption text-content-tertiary">{schedule.tz}</p>
        </div>
        <IconTooltip
          label={t('删除定时')}
          trigger={
            <Button
              variant="ghost"
              size="icon-xs"
              data-testid="automation-delete"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            />
          }
        >
          <Trash2 />
        </IconTooltip>
      </div>
      <p
        data-testid="automation-prompt"
        className="m-0 whitespace-pre-wrap break-words rounded-md bg-secondary px-2.5 py-2 text-meta text-content-secondary"
      >
        {schedule.prompt.trim() === '' ? t('使用任务描述') : schedule.prompt}
      </p>
      {schedule.pausedReason !== null && (
        <p
          className="m-0 break-words text-meta text-content-tertiary"
          title={schedule.pausedReason}
        >
          {schedulePauseReason(schedule.pausedReason, t)}
        </p>
      )}
      {!finished && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-meta text-content-secondary">
            {schedule.enabled ? t('已启用') : t('已暂停')}
          </span>
          <ToggleSwitch
            aria-label={t('启用定时')}
            data-testid="automation-enabled"
            checked={schedule.enabled}
            disabled={busy || (!allowEnable && !schedule.enabled)}
            onCheckedChange={(enabled) => void change(() => onEnabled(schedule.id, enabled))}
          />
        </div>
      )}
      {error !== null && (
        <p role="alert" title={error.detail} className="m-0 break-words text-meta text-destructive">
          {error.text}
        </p>
      )}
      <DeleteConfirm
        open={confirmDelete}
        title={t('确定删除这条定时？此操作不可撤销。')}
        summary={automationCadence(schedule, locale, t)}
        ariaLabel={t('删除定时')}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          void change(async () => {
            await onDelete(schedule.id);
            toastSuccess(t('已删除定时'));
          });
        }}
      />
    </section>
  );
}
