import type { RunListRow, RunTrace, RunTraceItem } from '@cairn/shared';
import { cn } from 'cn';
import { Download, ScrollText } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useLiveData } from '../api/provider.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { RouteDialog, RouteDialogCloseProvider } from '../overlay/route-dialog.js';
import { formatRunHeader, formatRunTime, scopedRunId, type TraceScope } from '../runs/run-items.js';
import { downloadRunTrace, useRunList, useRunTrace } from '../runs/run-trace-api.js';
import type { TraceNav } from '../runs/trace-nav.js';
import type { OarStreamBadgeStatus, OarStreamDisplayItem } from './stream-model.js';
import { OarStreamView } from './stream-view.js';

function mapTraceItemToDisplay(
  item: RunTraceItem,
  sessionId: string,
  seq: number,
): OarStreamDisplayItem {
  const base = {
    id: item.id,
    sessionId,
    runEpoch: 0,
    oarSeq: seq,
    globalSeq: seq,
    at: item.at,
    title: null,
    text: '',
    status: null,
    messageId: null,
    agentPath: [],
    spanId: null,
    payload: item,
  };
  switch (item.kind) {
    case 'user':
      return { ...base, kind: 'user', text: item.text, markdown: item.text };
    case 'reply':
      return { ...base, kind: 'assistant', text: item.text, markdown: item.text };
    case 'thinking':
      return { ...base, kind: 'thinking', text: item.text };
    case 'tool':
      return {
        ...base,
        kind: 'tool',
        callId: item.id,
        name: item.name,
        input: item.arguments,
        output: item.result,
        isError: item.isError,
        status: item.endedAt === null ? 'started' : item.isError ? 'failed' : 'completed',
      };
    case 'error':
      return { ...base, kind: 'error', text: item.text, code: null };
    case 'stopped':
      return { ...base, kind: 'lifecycle', state: 'stopped', text: 'stopped' };
    case 'wake':
      return { ...base, kind: 'lifecycle', state: 'wake', text: item.reason };
    case 'prompt':
      return { ...base, kind: 'user', text: item.text, markdown: item.text };
    case 'compaction':
      return {
        ...base,
        kind: 'lifecycle',
        state: 'compaction',
        text: item.trigger ?? 'compaction',
      };
    case 'step':
      return {
        ...base,
        kind: 'lifecycle',
        state: item.status,
        text: `${item.stepKind} · ${item.status}`,
      };
    case 'note':
    case 'model':
      return {
        ...base,
        kind: 'lifecycle',
        state: item.kind === 'note' ? (item.status ?? null) : (item.model ?? null),
        text: item.kind === 'note' ? item.text : (item.model ?? 'model'),
      };
  }
}

function streamStatusOfTrace(status: RunTrace['status']): OarStreamBadgeStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'done':
      return 'done';
    case 'stopped':
      return 'cancelled';
    default:
      return 'failed';
  }
}

export function OarTraceView({
  scope,
  runId,
  onSelect,
  onLoadedTrace,
  compact = false,
}: {
  scope: TraceScope;
  runId: string | null;
  stepId?: string | null;
  onSelect: (runId: string | null, stepId: string | null) => void;
  onOpenConversation?: ((projectId: string | null) => void) | undefined;
  onLoadedTrace?: ((trace: RunTrace | null) => void) | undefined;
  compact?: boolean;
  scopeInHeader?: boolean;
}) {
  const { locale, t } = useI18n();
  const listQuery = useRunList(scope, false, true, false);
  const runs: RunListRow[] = useMemo(
    () => (listQuery.data?.pages ?? []).flatMap((page) => page.runs),
    [listQuery.data],
  );
  const selectedRunId = scopedRunId(runs, scope, runId) ?? runs[0]?.id ?? null;
  const traceQuery = useRunTrace(selectedRunId);
  const trace = traceQuery.data ?? null;

  useEffect(() => {
    onLoadedTrace?.(trace);
  }, [onLoadedTrace, trace]);

  const items = useMemo(
    () =>
      trace === null
        ? []
        : trace.items.map((item, idx) => mapTraceItemToDisplay(item, trace.id, idx + 1)),
    [trace],
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="run-trace-view">
      {!compact && runs.length > 0 && (
        <aside
          data-testid="run-trace-rail"
          className="flex w-64 flex-none flex-col overflow-y-auto border-r border-border p-2"
        >
          {runs.map((row) => {
            const active = row.id === selectedRunId;
            return (
              <button
                key={row.id}
                type="button"
                data-run-row={row.id}
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelect(row.id, null)}
                className={cn(
                  'flex flex-col gap-0.5 rounded-(--radius-control) px-2.5 py-2 text-left text-ui hover:bg-hover',
                  active && 'bg-secondary font-medium text-foreground',
                )}
              >
                <span className="truncate text-foreground">
                  {row.firstLine.trim() || formatRunHeader(row.at, locale)}
                </span>
                <span className="text-caption text-content-tertiary">
                  {formatRunTime(row.at, locale)}
                </span>
              </button>
            );
          })}
        </aside>
      )}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 py-4">
        {traceQuery.isPending && selectedRunId !== null ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : traceQuery.isError ? (
          <EmptyState testId="run-trace-error" icon={ScrollText} title={t('未能加载轨迹')} />
        ) : items.length === 0 ? (
          <EmptyState testId="run-trace-empty" icon={ScrollText} title={t('暂无记录')} />
        ) : (
          <OarStreamView
            items={items}
            displayMode={trace?.kind === 'coordinator' ? 'coordinator' : 'worker'}
            streamStatus={trace === null ? null : streamStatusOfTrace(trace.status)}
          />
        )}
      </section>
    </div>
  );
}

export function OarTraceDialog({
  scope,
  nav,
  onOpenConversation,
}: {
  scope: TraceScope;
  nav: TraceNav;
  onOpenConversation?: ((projectId: string | null) => void) | undefined;
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const [activeTrace, setActiveTrace] = useState<RunTrace | null>(null);
  return (
    <RouteDialogCloseProvider value={nav.close}>
      <RouteDialog
        title={t('运行记录')}
        size="page"
        actions={
          <IconTooltip
            label={t('导出运行记录')}
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="run-trace-export"
                aria-label={t('导出运行记录')}
                disabled={activeTrace === null}
                onClick={() => {
                  if (activeTrace === null) return;
                  void downloadRunTrace(teamId, activeTrace).catch((error: unknown) => {
                    toastError(t('导出运行记录'), error);
                  });
                }}
              >
                <Download className="size-4" aria-hidden="true" />
              </Button>
            }
          >
            {t('导出运行记录')}
          </IconTooltip>
        }
        bleed
        lightDismiss
      >
        <div className="flex h-full min-h-0">
          <OarTraceView
            scope={scope}
            runId={nav.runId}
            stepId={nav.stepId}
            onSelect={nav.select}
            onOpenConversation={onOpenConversation}
            onLoadedTrace={setActiveTrace}
            scopeInHeader
          />
        </div>
      </RouteDialog>
    </RouteDialogCloseProvider>
  );
}
