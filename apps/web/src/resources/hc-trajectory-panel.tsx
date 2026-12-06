import { type HcTrajectoryEntry, useHcTrajectory } from '../api/hc.js';
import { SettingsPanel } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { cn } from '../lib/cn.js';

function durationLabel(t: TFunc, ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return t('{s} 秒', { s: seconds });
  return t('{m} 分 {s} 秒', { m: minutes, s: seconds });
}

function statusLabel(t: TFunc, entry: HcTrajectoryEntry): string {
  if (entry.state === 'live') {
    return entry.oscState === 'blocked' ? t('阻塞') : t('运行中');
  }
  return entry.oscState === 'failed' ? t('失败') : t('已完成');
}

function statusVariant(entry: HcTrajectoryEntry): 'outline' | 'secondary' {
  return entry.state === 'live' ? 'secondary' : 'outline';
}

export function HcTrajectoryPanel({ teamId, live }: { teamId?: string; live: boolean }) {
  const { t } = useI18n();
  const trajectoryQ = useHcTrajectory(teamId, live);
  const entries = trajectoryQ.data ?? [];

  if (!live || teamId === undefined || entries.length === 0) return null;

  const maxDuration = Math.max(1, ...entries.map((entry) => entry.durationMs ?? 0));

  return (
    <SettingsPanel
      header={
        <div className="flex w-full items-center justify-between gap-3">
          <h2 className="m-0 text-heading font-title text-foreground">{t('多 Agent 实时轨迹')}</h2>
        </div>
      }
    >
      <div data-testid="hc-trajectory-panel" className="flex min-w-0 flex-col">
        {entries.map((entry) => {
          const width = Math.max(4, Math.round(((entry.durationMs ?? 0) / maxDuration) * 100));
          return (
            <div
              key={entry.terminalTarget}
              data-testid="hc-trajectory-row"
              className="flex min-w-0 items-center gap-3 border-b border-border px-4 py-2.5 last:border-b-0"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="min-w-0 truncate text-body text-foreground">
                  {entry.taskTitle ?? entry.terminalTarget}
                </span>
                <span className="flex min-w-0 items-center gap-2 text-caption text-content-tertiary">
                  <span translate="no" className="truncate">
                    {entry.machine}
                  </span>
                  {entry.harness !== null && (
                    <span translate="no" className="truncate">
                      {entry.harness}
                    </span>
                  )}
                </span>
              </div>
              <Badge variant={statusVariant(entry)} data-osc-state={entry.oscState ?? undefined}>
                {statusLabel(t, entry)}
              </Badge>
              <div className="flex w-28 flex-none flex-col items-end gap-1">
                <span className="block h-0.5 w-full overflow-hidden rounded-full bg-secondary">
                  <span
                    className={cn(
                      'block h-full rounded-full',
                      entry.state === 'live' ? 'bg-(--card-button)' : 'bg-content-secondary',
                    )}
                    style={{ width: `${width}%` }}
                  />
                </span>
                {entry.durationMs !== null && (
                  <span className="text-caption text-content-tertiary tabular-nums">
                    {durationLabel(t, entry.durationMs)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </SettingsPanel>
  );
}
