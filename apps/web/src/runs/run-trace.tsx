import {
  RUN_PROBLEM_STATUSES,
  type RunListRow,
  type RunTrace,
  type RunTraceItem,
  type RunUsage,
} from '@cairn/shared';
import { cn } from 'cn';
import {
  Check,
  ChevronRight,
  ChevronsDownUp,
  Download,
  ScrollText,
  Timer,
  TriangleAlert,
  X,
} from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useChiefThreads, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { splitProjectsByArchive } from '../board/project-archive.js';
import { useNarrow } from '../board/use-narrow.js';
import { imPlatformLabel } from '../chief/im-channel.js';
import { TraceRowButton } from '../components/chat/trace-parts.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { SegmentedTabs } from '../components/segmented.js';
import { ToggleSwitch } from '../components/toggle-switch.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError } from '../components/ui/toaster.js';
import { fixtureProjects, useFixtureArchiveEdits } from '../fixtures/project-archive-edits.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { RouteDialog, RouteDialogCloseProvider } from '../overlay/route-dialog.js';
import {
  defaultItem,
  durationText,
  formatRunHeader,
  formatRunTime,
  fullText,
  isProblemItem,
  isWaitTool,
  ledgerItems,
  modelLabel,
  oneLine,
  placeSpans,
  scopedRunId,
  selectLedgerRuns,
  spanOf,
  stepTimeText,
  type TraceLane,
  type TraceScope,
  type TriggerFilter,
  toolTarget,
  traceStats,
  traceWindow,
  withoutWakeLine,
} from './run-items.js';
import { downloadRunTrace, useRunList, useRunTrace } from './run-trace-api.js';
import { TRACE_NONE, type TraceNav } from './trace-nav.js';

const STATUS_WORDS: Record<string, string> = {
  done: '完成',
  failed: '未完成',
  stopped: '已停止',
  running: '运行中',
  quota: '额度用尽',
};

const WAKE_WORDS: Record<string, string> = {
  settle: '任务完成',
  gate: '检查',
  failed: '任务失败',
  wake: '唤醒',
};

function compactionLabel(
  item: Extract<RunTraceItem, { kind: 'compaction' }>,
  t: (key: string) => string,
): string {
  const detail = [
    item.trigger === null ? '' : item.trigger === 'auto' ? t('自动') : t('手动'),
    item.preTokens === null ? '' : item.preTokens.toLocaleString('en-US'),
  ]
    .filter((part) => part !== '')
    .join(' · ');
  return detail === '' ? t('已压缩') : `${t('已压缩')} · ${detail}`;
}

function wakeLabel(reason: string, t: (key: string) => string): string {
  const kind = WAKE_WORDS[reason];
  return kind === undefined || reason === 'wake' ? t('自动唤醒') : `${t('自动唤醒')} · ${t(kind)}`;
}

function itemVerb(item: RunTraceItem, t: TFunc): string {
  switch (item.kind) {
    case 'user':
      return item.channel === undefined
        ? t('输入')
        : t('来自{platform}', { platform: imPlatformLabel(item.channel, t) });
    case 'wake':
      return t('唤醒');
    case 'prompt':
      return t('输入');
    case 'thinking':
      return t('思考');
    case 'reply':
      return t('回复');
    case 'model':
      return t('模型');
    case 'tool':
      return t('工具');
    case 'error':
      return t('错误');
    case 'stopped':
      return t('已停止');
    case 'compaction':
      return t('上下文');
    case 'note':
      return t('记录');
    case 'step':
      return t('步骤');
  }
}

function itemTarget(item: RunTraceItem, t: (key: string) => string): string {
  switch (item.kind) {
    case 'wake':
      return wakeLabel(item.reason, t);
    case 'tool':
      return toolTarget(item.name, item.arguments);
    case 'model':
      return item.model === null ? t('模型') : modelLabel(item.model);
    case 'compaction':
      return compactionLabel(item, t);
    case 'step':
      return item.stepKind;
    case 'error':
    case 'note':
    case 'user':
    case 'prompt':
    case 'thinking':
    case 'reply':
      return oneLine(item.text);
    case 'stopped':
      return '';
  }
}

function useDelayed(active: boolean, ms = 200): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(true), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);
  return shown;
}

interface RailEntry {
  key: string;
  threadId: string | null;
  projectId: string | null;
  name: string;
  count: number;
  tasks: string[];
}

function useRailEntries(): { general: RailEntry; projects: RailEntry[] } {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const [params] = useSearchParams();
  const fixture = resolveScenario(params);
  const edits = useFixtureArchiveEdits();
  const all = useRunList(null, false, !live || teamId !== undefined, true);
  const threads = useChiefThreads(teamId, live);
  const projects = useProjects(teamId, live, { includeArchived: true });
  const firstPage = all.data?.pages[0];
  const rows = firstPage?.runs ?? [];
  const counted = new Map(
    (firstPage?.problemCounts ?? []).map((entry) => [entry.threadId, entry.count]),
  );
  const entry = (projectId: string | null, name: string | null, label: string): RailEntry => {
    const threadId = live
      ? ((threads.data ?? []).find((thread) => (thread.projectId ?? null) === projectId)?.id ??
        null)
      : (rows.find((row) => row.kind === 'coordinator' && row.source === name)?.threadId ?? null);
    const owned = rows.filter((row) =>
      row.kind === 'task' ? name !== null && row.source === name : row.threadId === threadId,
    );
    const count = live
      ? threadId === null
        ? 0
        : (counted.get(threadId) ?? 0)
      : owned.filter((row) => RUN_PROBLEM_STATUSES.includes(row.status)).length;
    const tasks = [
      ...new Set(owned.filter((row) => row.kind === 'task').map((row) => row.firstLine)),
    ].slice(0, 3);
    return { key: projectId ?? 'general', threadId, projectId, name: label, count, tasks };
  };
  const listed = live
    ? splitProjectsByArchive(projects.data ?? []).active
    : fixtureProjects(fixture, edits).filter((project) => project.archivedAt == null);
  return {
    general: entry(null, null, t('Coordinator')),
    projects: listed.map((project) => entry(project.id, project.name, project.name)),
  };
}

function RailHeading({ children }: { children: ReactNode }) {
  return (
    <h3 className="m-0 px-2 pt-2 pb-1 text-meta font-normal text-content-tertiary">{children}</h3>
  );
}

function ConversationRail({
  scope,
  onOpen,
}: {
  scope: TraceScope;
  onOpen: ((projectId: string | null) => void) | undefined;
}) {
  const { t } = useI18n();
  const { general, projects } = useRailEntries();
  if (onOpen === undefined) return null;
  const current = scope.kind === 'coordinator' ? scope.threadId : null;
  const row = (entry: RailEntry) => {
    const selected = current !== null && entry.threadId === current;
    return (
      <Fragment key={entry.key}>
        <Button
          variant="ghost"
          aria-current={selected ? 'true' : undefined}
          data-rail-entry={entry.key}
          className="h-8 min-h-8 w-full justify-between gap-2 px-2 text-ui font-normal text-content-secondary aria-[current=true]:bg-(--hover-1) aria-[current=true]:text-foreground"
          onClick={() => onOpen(entry.projectId)}
        >
          <span className="min-w-0 truncate">{entry.name}</span>
          {entry.count > 0 && (
            <Badge
              variant="outline"
              aria-label={t('{n} 条出问题', { n: entry.count })}
              className="h-5 min-w-5 rounded-sm px-1 font-normal tabular-nums"
            >
              {entry.count}
            </Badge>
          )}
        </Button>
        {selected &&
          entry.tasks.map((task) => (
            <p
              key={task}
              data-rail-task=""
              className="m-0 flex h-7 min-w-0 items-center gap-2 pr-2 pl-5 text-meta text-content-tertiary"
            >
              <span className="flex-none">{t('任务')}</span>
              <span className="min-w-0 truncate text-content-secondary">{task}</span>
            </p>
          ))}
      </Fragment>
    );
  };
  return (
    <nav
      aria-label={t('对话')}
      data-testid="run-trace-rail"
      className="hidden w-52 flex-none flex-col gap-0.5 overflow-auto border-r border-border p-2 lg:flex"
    >
      <RailHeading>{t('通用')}</RailHeading>
      {row(general)}
      {projects.length > 0 && <RailHeading>{t('项目')}</RailHeading>}
      {projects.map(row)}
    </nav>
  );
}

function KindBadge({ item }: { item: RunTraceItem }) {
  const { t } = useI18n();
  return (
    <Badge
      variant={isProblemItem(item) ? 'default' : 'secondary'}
      data-kind-badge={isProblemItem(item) ? 'problem' : item.kind}
      className="h-5 min-w-9 rounded-sm px-1.5 font-normal"
    >
      {itemVerb(item, t)}
    </Badge>
  );
}

function itemText(item: RunTraceItem, t: TFunc): string {
  if (item.kind === 'tool') {
    const marker = isWaitTool(item) ? `${t('等你回答')} · ` : item.isError ? `${t('报错')} · ` : '';
    const result = oneLine(item.result).slice(0, 120);
    return `${toolTarget(item.name, item.arguments)} → ${marker}${result === '' ? t('没有输出') : result}`;
  }
  if (item.kind === 'user' || item.kind === 'prompt') return oneLine(withoutWakeLine(item.text));
  return itemTarget(item, t);
}

function itemTrailing(item: RunTraceItem, t: TFunc): string | undefined {
  const span = spanOf(item);
  const time = span.end > span.start ? durationText(span.end - span.start) : '';
  const tokens =
    item.kind === 'model' && item.usage !== null
      ? t('{n} tokens', { n: item.usage.input + item.usage.output })
      : '';
  const text = [time, tokens].filter((part) => part !== '').join(' · ');
  return text === '' ? undefined : text;
}

function matches(item: RunTraceItem, needle: string, t: TFunc): boolean {
  if (needle === '') return true;
  const raw =
    item.kind === 'tool'
      ? `${item.name} ${fullText(item.arguments)} ${fullText(item.result)}`
      : itemText(item, t);
  return raw.toLocaleLowerCase().includes(needle);
}

const LANES: { lane: TraceLane; label: string }[] = [
  { lane: 'input', label: '输入' },
  { lane: 'model', label: '模型' },
  { lane: 'tool', label: '工具' },
];

function Overview({
  items,
  actual,
  selectedId,
  needle,
  onSelect,
}: {
  items: readonly RunTraceItem[];
  actual: boolean;
  selectedId: string | null;
  needle: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const placed = placeSpans(items, actual);
  const total = traceWindow(items);
  const byId = new Map(items.map((item) => [item.id, item]));
  return (
    <div className="flex flex-none flex-col gap-1 py-2" data-testid="run-trace-overview">
      {LANES.map(({ lane, label }) => (
        <div key={lane} className="flex items-center gap-2">
          <span className="w-11 flex-none whitespace-nowrap text-meta text-content-tertiary">
            {t(label)}
          </span>
          <div className="relative h-3 min-w-0 flex-1 rounded-sm bg-(--hover-1)">
            {placed
              .filter(({ span }) => span.lane === lane)
              .map(({ span, left, width }) => {
                const item = byId.get(span.id);
                if (item === undefined) return null;
                const point = width === 0;
                const problem = isProblemItem(item);
                return (
                  <Button
                    key={span.id}
                    variant="ghost"
                    data-overview-item={span.id}
                    aria-label={`${itemVerb(item, t)} ${itemText(item, t)}`}
                    aria-current={selectedId === span.id ? 'true' : undefined}
                    onClick={() => onSelect(span.id)}
                    style={{
                      left: `${left * 100}%`,
                      width: point ? undefined : `max(4px, ${width * 100}%)`,
                    }}
                    className={cn(
                      'absolute top-0 h-3 min-w-0 cursor-pointer rounded-sm border-0 p-0 shadow-none outline-offset-1 hover:opacity-80 aria-[current=true]:outline-2 aria-[current=true]:outline-foreground',
                      point && 'top-0.5 size-2 -translate-x-1/2 rounded-full',
                      point &&
                        !problem &&
                        'rounded-full border border-content-tertiary bg-background hover:bg-background',
                      !point &&
                        !problem &&
                        (lane === 'tool'
                          ? 'bg-content-secondary hover:bg-content-secondary'
                          : 'bg-content-tertiary hover:bg-content-tertiary'),
                      isWaitTool(item) &&
                        'border border-dashed border-content-secondary bg-transparent hover:bg-transparent',
                      problem && 'bg-destructive hover:bg-destructive',
                      !matches(item, needle, t) && 'opacity-25',
                    )}
                  />
                );
              })}
          </div>
        </div>
      ))}
      {actual && total > 0 && (
        <div className="flex justify-between pl-13 text-meta text-content-tertiary tabular-nums">
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <span key={f}>{f === 0 ? '0' : durationText(total * f)}</span>
          ))}
        </div>
      )}
    </div>
  );
}

type LedgerEntry =
  | { kind: 'item'; item: RunTraceItem }
  | { kind: 'calls'; id: string; tools: RunTraceItem[] };

function ledgerEntries(items: readonly RunTraceItem[], foldCalls: boolean): LedgerEntry[] {
  if (!foldCalls) return items.map((item) => ({ kind: 'item', item }));
  const out: LedgerEntry[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (item.kind === 'tool' && !isProblemItem(item)) {
      if (last?.kind === 'calls') last.tools.push(item);
      else out.push({ kind: 'calls', id: `calls-${item.id}`, tools: [item] });
    } else out.push({ kind: 'item', item });
  }
  return out;
}

function StepRows({
  items,
  selectedId,
  problems,
  needle,
  foldCalls,
  onSelect,
}: {
  items: readonly RunTraceItem[];
  selectedId: string | null;
  problems: boolean;
  needle: string;
  foldCalls: boolean;
  onSelect: (stepId: string) => void;
}) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(100);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const visible = items.filter(
    (item) => (!problems || isProblemItem(item)) && matches(item, needle, t),
  );
  const entries = ledgerEntries(visible.slice(0, limit), foldCalls).flatMap(
    (entry): LedgerEntry[] =>
      entry.kind === 'calls' && opened.has(entry.id)
        ? entry.tools.map((item) => ({ kind: 'item', item }))
        : [entry],
  );
  return (
    <div className="flex flex-col py-1" data-testid="run-trace-steps">
      {entries.map((entry) => {
        if (entry.kind === 'calls')
          return (
            <div key={entry.id} data-run-calls={entry.id}>
              <TraceRowButton
                compact
                verb={
                  <Badge variant="secondary" className="h-5 min-w-9 rounded-sm px-1.5 font-normal">
                    {t('工具')}
                  </Badge>
                }
                target={t('{n} 次工具调用 · {names}', {
                  n: entry.tools.length,
                  names: [
                    ...new Set(entry.tools.map((tool) => (tool.kind === 'tool' ? tool.name : ''))),
                  ].join(', '),
                })}
                expandable
                className={STEP_ROW}
                onClick={() => setOpened((prev) => new Set([...prev, entry.id]))}
              />
            </div>
          );
        const { item } = entry;
        return (
          <div key={item.id} data-run-item={item.id}>
            <TraceRowButton
              compact
              verb={<KindBadge item={item} />}
              target={<StepText item={item} />}
              onClick={() => onSelect(item.id)}
              aria-current={selectedId === item.id ? 'true' : undefined}
              className={STEP_ROW}
              trailing={itemTrailing(item, t)}
            />
          </div>
        );
      })}
      {visible.length > limit && (
        <Button variant="ghost" className="w-full" onClick={() => setLimit((n) => n + 100)}>
          {t('显示更多')}
        </Button>
      )}
    </div>
  );
}

const STEP_ROW =
  'relative h-7.5 min-h-7.5 gap-2 rounded-none shadow-none aria-[current=true]:bg-(--hover-1) aria-[current=true]:shadow-[inset_2px_0_0_var(--foreground)]';

function StepText({ item }: { item: RunTraceItem }) {
  const { t } = useI18n();
  if (item.kind === 'tool') {
    const args = oneLine(item.arguments);
    const result = oneLine(item.result).slice(0, 120);
    return (
      <span className="font-mono text-code font-normal">
        <span className="text-foreground">{item.name}</span>
        {args !== '' && args !== '{}' && (
          <span className="text-content-secondary"> {args.slice(0, 80)}</span>
        )}
        <span className="text-content-tertiary"> → </span>
        {isWaitTool(item) && <span className="font-sans text-foreground">{t('等你回答')} · </span>}
        {item.isError && <span className="font-sans text-foreground">{t('报错')} · </span>}
        <span className="text-content-tertiary">{result === '' ? t('没有输出') : result}</span>
      </span>
    );
  }
  const quiet = item.kind === 'thinking' || item.kind === 'model';
  return (
    <span className={cn('font-normal', quiet ? 'text-content-secondary' : 'text-foreground')}>
      {itemText(item, t)}
    </span>
  );
}

type InspectorTab = 'summary' | 'args' | 'result' | 'raw' | 'timing';

function tabsFor(item: RunTraceItem): InspectorTab[] {
  if (item.kind === 'tool') return ['summary', 'args', 'result', 'timing'];
  if (item.kind === 'model') return ['summary', 'timing'];
  if ('text' in item) return ['summary', 'raw'];
  return ['summary'];
}

const TAB_WORDS: Record<InspectorTab, string> = {
  summary: '概要',
  args: '参数',
  result: '结果',
  raw: '原文',
  timing: '时间',
};

function Block({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="m-0 text-meta font-normal text-content-tertiary">{label}</h3>
      <pre
        translate="no"
        className="m-0 max-h-64 overflow-auto rounded-md bg-card p-2 font-mono text-code whitespace-pre-wrap text-content-secondary shadow-(--edge-ring) [overflow-wrap:anywhere]"
      >
        {value}
      </pre>
    </div>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-ui">
      {rows.map(([label, value]) => (
        <Fragment key={label}>
          <dt className="text-content-tertiary">{label}</dt>
          <dd className="m-0 min-w-0 break-words text-foreground tabular-nums">{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function usageText(usage: RunUsage, t: TFunc): string {
  return t('输入 {input} · 输出 {output} · 缓存读 {cacheRead} · 缓存写 {cacheWrite}', {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
  });
}

function Inspector({
  item,
  items,
  trace,
  locale,
  onSelect,
}: {
  item: RunTraceItem;
  items: readonly RunTraceItem[];
  trace: RunTrace;
  locale: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const tabs = tabsFor(item);
  const [picked, setPicked] = useState<InspectorTab>('summary');
  const tab = tabs.includes(picked) ? picked : 'summary';
  const span = spanOf(item);
  const took = span.end > span.start ? durationText(span.end - span.start) : null;
  const index = items.findIndex((candidate) => candidate.id === item.id);
  const parent =
    item.kind === 'tool'
      ? (items.find((candidate) => candidate.id === item.parentId) ??
        items.slice(0, index).findLast((candidate) => candidate.kind === 'model'))
      : undefined;
  const state = isProblemItem(item)
    ? t('报错')
    : isWaitTool(item)
      ? t('等你回答')
      : item.kind === 'tool' && item.endedAt === null
        ? t('没有结束')
        : t('完成');
  const summary: [string, ReactNode][] = [[t('状态'), state]];
  if (parent !== undefined)
    summary.push([
      t('属于'),
      <Button
        key="parent"
        variant="link"
        className="h-auto p-0 text-ui"
        onClick={() => onSelect(parent.id)}
      >
        {`${itemVerb(parent, t)} ${itemTarget(parent, t)}`}
      </Button>,
    ]);
  summary.push([t('开始'), formatRunHeader(span.start, locale)]);
  if (took !== null) summary.push([t('用时'), took]);
  if (item.kind === 'model') {
    if (item.model !== null) summary.push([t('模型'), item.model]);
    summary.push([t('用量'), item.usage === null ? t('未记录') : usageText(item.usage, t)]);
    if (item.usage !== null && span.end > span.start)
      summary.push([
        t('吞吐'),
        `${Math.round(item.usage.output / ((span.end - span.start) / 1000))} tok/s`,
      ]);
  }
  if (item.kind === 'wake') summary.push([t('原因'), wakeLabel(item.reason, t)]);
  const raw = 'text' in item ? withoutWakeLine(item.text) : '';
  return (
    <div className="flex flex-col gap-3">
      {tabs.length > 1 && (
        <SegmentedTabs
          quiet
          value={tab}
          onChange={setPicked}
          label={t('步骤详情')}
          options={tabs.map((value) => ({ value, label: t(TAB_WORDS[value]) }))}
        />
      )}
      {tab === 'summary' && (
        <>
          <Facts rows={summary} />
          {item.kind === 'error' && (
            <p className="m-0 text-ui text-foreground">
              {t('再发一条消息，Coordinator 会接着这一轮继续。')}
            </p>
          )}
          {item.kind === 'tool' && <Block label={t('参数')} value={fullText(item.arguments)} />}
          {item.kind === 'tool' && (
            <Block
              label={item.isError ? t('错误') : t('结果')}
              value={fullText(item.result) || t('没有输出')}
            />
          )}
          {item.kind === 'tool' && item.truncated && (
            <p className="m-0 text-meta text-content-tertiary">
              {t('内容过大，已省略，导出 JSON 查看完整记录')}
            </p>
          )}
          {raw !== '' && (
            <Block
              label={item.kind === 'reply' ? t('输出') : t('内容')}
              value={oneLine(raw).slice(0, 400)}
            />
          )}
        </>
      )}
      {tab === 'args' && item.kind === 'tool' && (
        <Block label={t('参数')} value={fullText(item.arguments) || '{}'} />
      )}
      {tab === 'result' && item.kind === 'tool' && (
        <Block
          label={item.isError ? t('错误') : t('结果')}
          value={fullText(item.result) || t('没有输出')}
        />
      )}
      {tab === 'raw' && <Block label={t('原文')} value={raw} />}
      {tab === 'timing' && (
        <Facts
          rows={[
            [t('开始'), stepTimeText(span.start, locale)],
            [t('用时'), took ?? t('未记录')],
            ...(took !== null && trace.finishedAt !== null && trace.finishedAt > trace.startedAt
              ? ([
                  [
                    t('占本轮'),
                    `${Math.round(((span.end - span.start) / (trace.finishedAt - trace.startedAt)) * 100)}%`,
                  ],
                ] as [string, ReactNode][])
              : []),
            [t('时间来源'), took === null ? t('只记录了开始时间') : t('记录的开始和结束')],
          ]}
        />
      )}
    </div>
  );
}

function StatsBar({ trace, items }: { trace: RunTrace; items: readonly RunTraceItem[] }) {
  const { t } = useI18n();
  const stats = traceStats(trace, items);
  const pace = stats.tokensPerSecond === null ? '' : ` · ${stats.tokensPerSecond} tok/s`;
  const cache = stats.cacheHit === null ? '' : ` · ${t('缓存命中 {n}%', { n: stats.cacheHit })}`;
  const modelsText = [...new Set(trace.models.map(modelLabel))].join(' · ');
  return (
    <div
      className="flex min-w-0 flex-none flex-nowrap items-center gap-0.5 overflow-hidden pt-2 whitespace-nowrap"
      data-testid="run-trace-stats"
    >
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="-ml-1.5 flex-none px-1.5 whitespace-nowrap text-meta text-content-tertiary tabular-nums"
            />
          }
        >
          {t('本轮 {steps} 步 · {tools} 次工具', { steps: stats.steps, tools: stats.tools })}
          {pace}
        </PopoverTrigger>
        <PopoverContent align="start" className="w-64">
          <Facts
            rows={[
              [t('模型时间'), durationText(stats.modelMs)],
              [t('工具时间'), durationText(stats.toolMs)],
              [
                t('吞吐'),
                stats.tokensPerSecond === null ? t('未记录') : `${stats.tokensPerSecond} tok/s`,
              ],
            ]}
          />
        </PopoverContent>
      </Popover>
      {stats.tokens > 0 && (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                className="min-w-0 shrink justify-start overflow-hidden px-1.5 whitespace-nowrap text-meta text-content-tertiary tabular-nums"
              />
            }
          >
            <span className="truncate">
              {t('{n} tokens', { n: stats.tokens })}
              {cache}
            </span>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64">
            <Facts
              rows={[
                [t('未缓存输入'), String(stats.usage.input)],
                [t('缓存读'), String(stats.usage.cacheRead)],
                [t('缓存写'), String(stats.usage.cacheWrite)],
                [t('输出'), String(stats.usage.output)],
              ]}
            />
          </PopoverContent>
        </Popover>
      )}
      {trace.models.length > 0 && (
        <span className="min-w-0 truncate px-2 text-meta text-content-tertiary" title={modelsText}>
          {modelsText}
        </span>
      )}
    </div>
  );
}

function ViewToggle({
  label,
  pressed,
  onToggle,
  testId,
  children,
}: {
  label: string;
  pressed: boolean;
  onToggle: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    <IconTooltip
      label={label}
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          aria-pressed={pressed}
          data-testid={testId}
          className="aria-pressed:bg-(--hover-1) aria-pressed:text-foreground"
          onClick={onToggle}
        />
      }
    >
      {children}
    </IconTooltip>
  );
}

export function RunTraceView({
  scope,
  runId,
  stepId,
  onSelect,
  onOpenConversation,
  compact = false,
}: {
  scope: TraceScope;
  runId: string | null;
  stepId: string | null;
  onSelect: (runId: string | null, stepId: string | null) => void;
  onOpenConversation?: ((projectId: string | null) => void) | undefined;
  compact?: boolean;
}) {
  const { t, locale } = useI18n();
  const { live, teamId } = useLiveData();
  const narrow = useNarrow() || compact;
  const [trigger, setTrigger] = useState<TriggerFilter>('all');
  const [problems, setProblems] = useState(false);
  const [search, setSearch] = useState('');
  const [actual, setActual] = useState(true);
  const [foldCalls, setFoldCalls] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [closed, setClosed] = useState(false);
  const problemsId = useId();
  const list = useRunList(scope, false, true);
  const rows: RunListRow[] = list.data?.pages.flatMap((page) => page.runs) ?? [];
  const selectedId = scopedRunId(rows, scope, runId);
  const turns = selectLedgerRuns(rows, scope, 'all', false, '');
  const ledger = selectLedgerRuns(rows, scope, trigger, problems, '');
  const latest = ledger.at(-1)?.id ?? null;
  const activeId = selectedId ?? (runId === null ? latest : runId === TRACE_NONE ? null : runId);
  const detail = useRunTrace(activeId);
  const trace =
    detail.data !== undefined &&
    (scope.kind === 'coordinator'
      ? detail.data.kind === 'coordinator' && detail.data.threadId === scope.threadId
      : detail.data.kind === 'task' && detail.data.todoId === scope.todoId)
      ? detail.data
      : null;
  const items = useMemo(() => (trace === null ? [] : ledgerItems(trace)), [trace]);
  const selected = items.find((item) => item.id === stepId) ?? defaultItem(items);
  const needle = search.trim().toLocaleLowerCase();
  const steps = useDelayed(list.isLoading);
  const ledgerRef = useRef<HTMLElement | null>(null);
  const scrolledRef = useRef<string | null>(null);
  const loadedRun = trace?.id ?? null;
  useEffect(() => {
    if (activeId === null || scrolledRef.current === activeId || loadedRun !== activeId) return;
    const row = ledgerRef.current?.querySelector(`[data-run-row="${activeId}"]`);
    if (row == null) return;
    scrolledRef.current = activeId;
    const frame = requestAnimationFrame(() => row.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [activeId, loadedRun]);
  const selectRun = (id: string) => {
    setInspecting(false);
    setClosed(false);
    onSelect(id, null);
  };
  const selectStep = (id: string) => {
    if (activeId !== null) onSelect(activeId, id);
    setClosed(false);
    setInspecting(true);
  };
  const turnOf = (id: string) =>
    list.hasNextPage ? null : turns.findIndex((row) => row.id === id) + 1;
  const searching = needle !== '';
  const visibleRuns = ledger.filter(
    (row) =>
      !searching || row.id === activeId || row.firstLine.toLocaleLowerCase().includes(needle),
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="run-trace-view">
      {!narrow && <ConversationRail scope={scope} onOpen={onOpenConversation} />}
      {(!narrow || !inspecting) && (
        <section
          ref={ledgerRef}
          className="flex min-h-0 min-w-0 flex-1 flex-col p-4"
          aria-label={t('轨迹')}
        >
          <div className="flex flex-none flex-wrap items-center gap-2">
            <SegmentedTabs
              quiet
              value={trigger}
              onChange={setTrigger}
              label={t('筛选轨迹')}
              options={[
                { value: 'all', label: t('全部'), testId: 'trace-filter-all' },
                { value: 'sent', label: t('你发的'), testId: 'trace-filter-sent' },
                { value: 'wake', label: t('自动唤醒'), testId: 'trace-filter-wake' },
              ]}
            />
            <label
              htmlFor={problemsId}
              className="flex items-center gap-2 text-ui text-content-secondary"
            >
              <ToggleSwitch
                id={problemsId}
                checked={problems}
                onCheckedChange={setProblems}
                data-testid="trace-filter-problems"
              />
              {t('只看出问题的')}
            </label>
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('在这个对话里搜索')}
              aria-label={t('搜索轨迹')}
              className="h-8 min-w-36 flex-1"
            />
            <ViewToggle
              label={t('按实际时长')}
              pressed={actual}
              onToggle={() => setActual((on) => !on)}
              testId="trace-toggle-duration"
            >
              <Timer />
            </ViewToggle>
            <ViewToggle
              label={t('折叠工具调用')}
              pressed={foldCalls}
              onToggle={() => setFoldCalls((on) => !on)}
              testId="trace-toggle-calls"
            >
              <ChevronsDownUp />
            </ViewToggle>
          </div>
          {trace !== null && items.length > 0 && (
            <Overview
              items={items}
              actual={actual}
              selectedId={closed ? null : (selected?.id ?? null)}
              needle={needle}
              onSelect={selectStep}
            />
          )}
          <div className="flex min-h-0 flex-1 flex-col overflow-auto">
            {steps && (
              <div className="mt-3 flex flex-col gap-2" aria-busy="true">
                <span role="status" className="sr-only">
                  {t('正在加载轨迹…')}
                </span>
                {[0, 1, 2].map((n) => (
                  <Skeleton key={n} className="h-9" />
                ))}
              </div>
            )}
            {list.isError && !list.isLoading && (
              <EmptyState
                testId="run-trace-error"
                icon={TriangleAlert}
                title={t('未能加载轨迹')}
                action={{
                  label: t('重试'),
                  onClick: () => void list.refetch(),
                  disabled: list.isFetching,
                }}
              />
            )}
            {!steps &&
              !list.isPending &&
              !list.isError &&
              visibleRuns.length === 0 &&
              !list.hasNextPage && (
                <EmptyState
                  testId="run-trace-empty"
                  icon={ScrollText}
                  title={
                    searching || trigger !== 'all' || problems
                      ? t('没有符合条件的记录')
                      : t('暂无轨迹')
                  }
                />
              )}
            {!steps && !list.isError && visibleRuns.length > 0 && (
              <ul className="m-0 mt-1 flex list-none flex-col p-0">
                {visibleRuns.map((row) => {
                  const open = row.id === activeId;
                  const first = row.firstLine === '' ? t('自动唤醒') : row.firstLine;
                  return (
                    <li
                      key={row.id}
                      data-run-row={row.id}
                      className="min-w-0 border-t border-border first:border-t-0"
                    >
                      <Button
                        variant="ghost"
                        aria-expanded={open}
                        data-trace-state={
                          row.status === 'running'
                            ? 'running'
                            : RUN_PROBLEM_STATUSES.includes(row.status)
                              ? 'failed'
                              : 'done'
                        }
                        title={first}
                        className="h-8 min-h-8 w-full justify-start gap-2 rounded-none px-2 text-ui font-normal text-content-secondary"
                        onClick={() => (open ? onSelect(TRACE_NONE, null) : selectRun(row.id))}
                      >
                        {(() => {
                          const n = turnOf(row.id);
                          return n === null ? null : (
                            <span className="flex-none text-meta text-content-tertiary tabular-nums">
                              {t('第 {n} 轮', { n })}
                            </span>
                          );
                        })()}
                        <ChevronRight
                          aria-hidden="true"
                          className={cn(
                            'size-4 flex-none text-content-tertiary transition-transform',
                            open && 'rotate-90',
                          )}
                        />
                        {row.status === 'running' ? (
                          <span className="size-4 flex-none" />
                        ) : RUN_PROBLEM_STATUSES.includes(row.status) ? (
                          <X
                            aria-label={t(STATUS_WORDS[row.status] ?? '')}
                            className="size-4 flex-none text-foreground"
                          />
                        ) : (
                          <Check
                            aria-hidden="true"
                            className="size-4 flex-none text-content-tertiary"
                          />
                        )}
                        <span
                          className={cn(
                            'min-w-0 truncate',
                            open && 'text-foreground',
                            row.status === 'running' && 'shimmer motion-reduce:shimmer-none',
                          )}
                        >
                          {first}
                        </span>
                        <span className="ml-auto flex-none pl-2 text-meta text-content-tertiary tabular-nums">
                          {formatRunTime(row.at, locale)}
                          <span className="max-sm:hidden">
                            {[
                              row.quiet === true ? t('无更新') : '',
                              row.durationMs === null ? '' : durationText(row.durationMs),
                              row.toolCount > 0 ? t('{n} 次工具', { n: row.toolCount }) : '',
                            ]
                              .filter((part) => part !== '')
                              .map((part) => ` · ${part}`)
                              .join('')}
                          </span>
                        </span>
                      </Button>
                      {open && (
                        <div>
                          {trace === null && detail.isLoading && (
                            <p className="m-0 px-3 py-2 text-meta text-content-tertiary">
                              {t('正在加载…')}
                            </p>
                          )}
                          {trace === null && detail.isError && (
                            <div className="px-3 py-2">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => void detail.refetch()}
                              >
                                {t('未能加载，重试')}
                              </Button>
                            </div>
                          )}
                          {trace === null && !detail.isLoading && !detail.isError && (
                            <EmptyState
                              icon={ScrollText}
                              title={t('找不到这条运行记录')}
                              className="py-2"
                            />
                          )}
                          {trace !== null && (
                            <StepRows
                              items={items}
                              selectedId={closed ? null : (selected?.id ?? null)}
                              problems={problems}
                              needle={needle}
                              foldCalls={foldCalls}
                              onSelect={selectStep}
                            />
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {list.hasNextPage && (
              <Button
                variant="ghost"
                className="mt-3"
                disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {t('加载更多')}
              </Button>
            )}
          </div>
          {trace !== null && <StatsBar trace={trace} items={items} />}
        </section>
      )}
      {(!narrow || inspecting) && !closed && (trace !== null || detail.isLoading) && (
        <aside
          className="flex min-h-0 w-full flex-col gap-3 overflow-auto border-l border-border p-4 lg:w-84 lg:flex-none lg:pr-6"
          aria-label={t('步骤详情')}
          data-testid="run-trace-inspector"
        >
          {narrow && (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-1 w-fit"
              onClick={() => setInspecting(false)}
            >
              {t('返回轨迹')}
            </Button>
          )}
          {trace !== null && (
            <>
              <div className="flex items-center gap-2">
                {selected !== undefined && <KindBadge item={selected} />}
                <h2 className="m-0 min-w-0 flex-1 truncate text-ui font-normal text-foreground tabular-nums">
                  {(() => {
                    if (selected === undefined) return trace.title || t('自动唤醒');
                    const step = items.findIndex((item) => item.id === selected.id) + 1;
                    const turn = activeId === null ? null : turnOf(activeId);
                    return turn === null
                      ? t('第 {step} 步', { step })
                      : t('第 {turn} 轮 · 第 {step} 步', { turn, step });
                  })()}
                </h2>
                <div className="flex flex-none items-center">
                  <IconTooltip
                    label={t('导出 JSON')}
                    side="bottom"
                    trigger={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('导出 JSON')}
                        data-testid="run-trace-export"
                        onClick={() =>
                          void downloadRunTrace(live ? teamId : undefined, trace).catch((error) =>
                            toastError(t('下载失败，请重试。'), error),
                          )
                        }
                      />
                    }
                  >
                    <Download />
                  </IconTooltip>
                  {!narrow && (
                    <IconTooltip
                      label={t('收起详情')}
                      side="bottom"
                      trigger={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t('收起详情')}
                          data-testid="run-trace-inspector-close"
                          onClick={() => setClosed(true)}
                        />
                      }
                    >
                      <X />
                    </IconTooltip>
                  )}
                </div>
              </div>
              {selected !== undefined && (
                <Inspector
                  key={selected.id}
                  item={selected}
                  items={items}
                  trace={trace}
                  locale={locale}
                  onSelect={selectStep}
                />
              )}
            </>
          )}
        </aside>
      )}
    </div>
  );
}

export function RunTraceDialog({
  scope,
  nav,
  onOpenConversation,
}: {
  scope: TraceScope;
  nav: TraceNav;
  onOpenConversation?: ((projectId: string | null) => void) | undefined;
}) {
  const { t } = useI18n();
  return (
    <RouteDialogCloseProvider value={nav.close}>
      <RouteDialog title={t('运行记录')} size="page" bleed lightDismiss>
        <div className="flex h-full min-h-0">
          <RunTraceView
            scope={scope}
            runId={nav.runId}
            stepId={nav.stepId}
            onSelect={nav.select}
            onOpenConversation={onOpenConversation}
          />
        </div>
      </RouteDialog>
    </RouteDialogCloseProvider>
  );
}
