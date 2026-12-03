import { type StepPromptOrigin, serverText } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { joinMeta } from '../board/rel-time.js';
import { CoordinatorFixLinks } from '../chief/chief-message-rows.js';
import { TranscriptReportCard } from '../chief/research-report.js';
import { ThinkingRow } from '../components/chat/agent-rows.js';
import { TaskLiveRow } from '../components/chat/live-row.js';
import {
  type BubbleRun,
  MESSAGE_COL_MAX_CLS,
  MessageBubble,
} from '../components/chat/message-bubble.js';
import { MessageMeta } from '../components/chat/message-meta.js';
import {
  NOTICE_ACTION_CLS,
  NoticeLine,
  splitBlockedNotice,
} from '../components/chat/notice-line.js';
import { type UnsentActions, UnsentSendRetry } from '../components/chat/unsent-send-retry.js';
import { useCopyWithToast } from '../components/copy-icon-button.js';
import { Disclosure } from '../components/disclosure.js';
import { MachineIcon } from '../components/machine-label.js';
import { SegmentedTabs } from '../components/segmented.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../components/ui/collapsible.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { Separator } from '../components/ui/separator.js';
import type { RobotPara, TranscriptItem } from '../fixtures/records.js';
import type { Locale } from '../i18n/locale.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { Clock, Copy } from '../icons/index.js';
import { inlineSegments } from '../lib/markdown.js';
import { BackgroundTasks } from './background-tasks.js';
import { ChatMarkdown, TaskCard } from './chat-markdown.js';
import { failFactsText } from './fail-facts.js';
import { splitRetryLessonsBlock } from './retry-lessons.js';
import { Segments } from './segments.js';
import { parseStepPrompt } from './step-prompt-parse.js';
import { WorkTrace } from './work-trace.js';

interface TranscriptProps {
  transcript: TranscriptItem[];
  result?: ReactNode;
  unsentActions?: UnsentActions;
}

const ROW_BASE = 'flex items-start';
const AGENT_ROW = 'chat-row--agent group/message flex flex-col items-start';
const USER_ROW = 'chat-row--user group/message flex flex-col items-end';

const SCROLLER_ITEM_STYLE = { contentVisibility: 'visible' } as const;

function hasMessageMeta(item: TranscriptItem | undefined): boolean {
  return item?.kind === 'robot' || item?.kind === 'review' || item?.kind === 'verify';
}

function endsWithAgentRow(item: TranscriptItem | undefined): boolean {
  if (item == null) return false;
  if (item.kind === 'streaming') return true;
  return item.kind === 'robot' && item.footer == null;
}

const ROW_MARGIN_KINDS = new Set<TranscriptItem['kind']>([
  'robot',
  'streaming',
  'review',
  'verify',
  'report',
  'thinking',
  'chief',
  'user',
]);

function needsSectionSeparator(item: TranscriptItem, prev: TranscriptItem | undefined): boolean {
  if (prev?.kind === 'note' || prev?.kind === 'automatic-retry') return false;
  return (
    hasMessageMeta(prev) &&
    (item.kind === 'robot' ||
      item.kind === 'streaming' ||
      item.kind === 'review' ||
      item.kind === 'verify' ||
      item.kind === 'report')
  );
}

function rowMargin(item: TranscriptItem, prev: TranscriptItem | undefined): string {
  if (prev?.kind === 'note' || prev?.kind === 'automatic-retry') return 'mt-1.5';
  switch (item.kind) {
    case 'robot':
    case 'streaming':
    case 'review':
    case 'verify':
    case 'report':
      return hasMessageMeta(prev) ? 'mt-5' : endsWithAgentRow(prev) ? 'mt-1' : 'mt-5';
    case 'chief':
      return hasMessageMeta(prev) ? 'mt-3' : 'mt-1';
    case 'user':
      return hasMessageMeta(prev) ? 'mt-3' : prev?.kind === 'user' ? 'mt-0.5' : 'mt-5';
    default:
      return prev?.kind === 'step-prompt' ? 'mt-1.5' : '';
  }
}

const PARA = 'chat-para m-0';
const PARA_GAP = 'mt-2';
const FINDING_SEVERITY_LABEL = {
  blocking: '必须修改',
  suggestion: '可改进',
  info: '备注',
} as const;

const AGENT_TEXT_CLS =
  'chat-text agent-measure min-w-0 font-sans text-ui leading-5.5 break-words text-(--foreground)';

function Para({ para, gap = false }: { para: RobotPara; gap?: boolean }) {
  const quoteSkin =
    'border-l-4 border-(--border) bg-(--muted) pt-1.5 pr-2 pb-1.5 pl-4 [background-clip:content-box] text-foreground';
  if (para.quote === true) {
    return (
      <p className={`${PARA} ${quoteSkin}${gap ? ` ${PARA_GAP}` : ''}`}>
        <Segments segments={para.segments} codeClassName="chat-code" />
      </p>
    );
  }
  if (para.ordinal != null) {
    return (
      <p
        className={`${PARA} relative pl-5${gap ? ` ${PARA_GAP}` : ''}`}
        data-ordinal={para.ordinal}
      >
        <span className="absolute left-0">{para.ordinal}.</span>
        <Segments segments={para.segments} codeClassName="chat-code" />
      </p>
    );
  }
  return (
    <p className={`${PARA}${gap ? ` ${PARA_GAP}` : ''}`}>
      <Segments segments={para.segments} codeClassName="chat-code" />
    </p>
  );
}

function ownerRun(
  prev: TranscriptItem | undefined,
  next: TranscriptItem | undefined,
): BubbleRun | undefined {
  const joinsPrev = prev?.kind === 'user';
  const joinsNext = next?.kind === 'user';
  if (joinsPrev && joinsNext) return 'middle';
  if (joinsPrev) return 'last';
  if (joinsNext) return 'first';
  return undefined;
}

function Row({
  item,
  prev,
  next,
  t,
  locale,
  defaultExpanded,
  entering,
  enteringUser,
  unsentActions,
}: {
  item: TranscriptItem;
  prev: TranscriptItem | undefined;
  next: TranscriptItem | undefined;
  t: TFunc;
  locale: Locale;
  defaultExpanded: boolean;
  entering: Set<string>;
  enteringUser: string | null;
  unsentActions?: UnsentActions | undefined;
}) {
  const margin = rowMargin(item, prev);
  switch (item.kind) {
    case 'run':
      return (
        <div
          data-testid="transcript-time-divider"
          className="mt-5 inline-flex w-full flex-wrap items-center gap-1.5 text-meta tabular-nums text-(--text-tertiary)"
        >
          {item.at != null && <span>{item.at}</span>}
          {item.at != null && item.machine != null && <span aria-hidden="true">·</span>}
          {item.machine != null && (
            <span className="inline-flex items-center gap-1">
              <MachineIcon machine={{ id: null, name: item.machine }} className="size-4" />
              <span>{t('运行在 {m} 上', { m: item.machine })}</span>
            </span>
          )}
          {item.cancelled === true && (
            <span className="chat-stamp-cancelled text-(--fail-fg)">
              {item.at != null || item.machine != null ? '· ' : ''}
              {t('已取消')}
            </span>
          )}
        </div>
      );
    case 'question':
      return (
        <div
          data-testid="transcript-question"
          className="mt-5 agent-measure flex flex-col gap-2 py-2 text-ui"
        >
          {item.questions.map((q) => (
            <div key={q.header} className="flex flex-col gap-1">
              <div className="text-meta text-(--text-tertiary)">{q.header}</div>
              <div className="text-foreground">
                <ChatMarkdown text={q.question} />
              </div>
              {q.options.length > 0 && (
                <ul
                  className="m-0 flex list-none flex-wrap gap-1.5 p-0"
                  data-slot="question-options"
                >
                  {q.options.map((o) => (
                    <li
                      key={o.label}
                      title={o.description}
                      className="rounded-(--radius-control) bg-(--menu-hover) px-2 py-0.5 text-meta text-foreground"
                    >
                      {o.label}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
          <div className="text-meta text-(--text-tertiary)">
            {item.status === 'pending'
              ? t('等待你的回复')
              : item.status === 'answered'
                ? t('已回答')
                : t('已取消')}
          </div>
        </div>
      );
    case 'note':
      return (
        <NoticeLine layout="separator" className="mt-5" testId="transcript-note">
          {item.key === undefined
            ? t(item.text, item.vars)
            : serverText(locale, item.key, item.vars)}
        </NoticeLine>
      );
    case 'automatic-retry': {
      const headline = t(item.headline.key, item.headline.params);
      const label =
        item.attempt > 0 && item.maxAttempts !== null
          ? t('{reason} · 自动重试（第 {attempt}/{max} 次）', {
              reason: headline,
              attempt: item.attempt,
              max: item.maxAttempts,
            })
          : item.attempt > 0
            ? t('{reason} · 自动重试（第 {attempt} 次）', {
                reason: headline,
                attempt: item.attempt,
              })
            : t('{reason} · 自动重试', { reason: headline });
      const priorError =
        item.priorError != null && item.priorError.trim() !== '' ? item.priorError : null;
      return (
        <NoticeLine
          layout="separator"
          className="mt-5"
          testId="transcript-automatic-retry"
          detail={priorError !== null ? { lines: [], raw: priorError } : undefined}
          detailTestId="automatic-retry-raw-error"
        >
          {label}
        </NoticeLine>
      );
    }
    case 'step-prompt':
      return <StepPromptRow item={item} t={t} />;
    case 'scheduled':
      return (
        <div
          data-testid="schedule-wake-marker"
          className="mt-5 flex items-center gap-1.5 text-meta text-(--text-tertiary)"
        >
          <Clock width={13} height={13} />
          {t('由定时发起')}
        </div>
      );
    case 'scheduled-turn':
      return (
        <Collapsible className="mt-5" defaultOpen={false} data-testid="scheduled-turn">
          <CollapsibleTrigger
            render={<Button variant="ghost" className="text-meta text-(--text-secondary)" />}
          >
            <Clock width={13} height={13} />
            {t('由定时发起')}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <Transcript transcript={item.items} />
          </CollapsibleContent>
        </Collapsible>
      );
    case 'automation-completed':
      return (
        <div className="mt-5 text-meta text-(--text-tertiary)" data-testid="automation-completed">
          {t('完成')}
        </div>
      );
    case 'chief':
      return (
        <div className={`${ROW_BASE} ${margin}`}>
          <NoticeLine layout="plain" className="w-full">
            {t('由 Coordinator 发起')}
          </NoticeLine>
        </div>
      );
    case 'user': {
      const sending = item.delivery === 'sending';
      const failed = item.delivery === 'failed';
      const copy = item.markdown ?? item.text;
      const outboxKey = item.outboxKey;
      const keyId = outboxKey ?? item.id;
      return (
        <div
          className={`${USER_ROW} ${margin} ${keyId != null && keyId === enteringUser ? 'message-enter' : ''}`}
        >
          <div className={`relative flex ${MESSAGE_COL_MAX_CLS} flex-col items-end pe-1.5`}>
            <MessageMeta
              side="owner"
              actions={{
                at: item.createdAt,
                fallbackAt: item.at,
                text: copy,
                onWithdraw:
                  failed && outboxKey != null && unsentActions?.withdraw !== undefined
                    ? () => unsentActions.withdraw?.(outboxKey)
                    : undefined,
              }}
              disabled={sending}
            >
              <MessageBubble
                side="owner"
                run={ownerRun(prev, next)}
                className={`break-words ${
                  item.markdown != null
                    ? 'whitespace-normal [&>:first-child]:mt-0 [&>:last-child]:mb-0'
                    : 'whitespace-pre-wrap'
                } ${sending ? 'opacity-55' : ''}`}
                data-testid="user-bubble"
                {...(sending
                  ? { 'data-delivery': 'sending' }
                  : failed
                    ? { 'data-delivery': 'failed' }
                    : {})}
                {...(item.markdown != null ? { 'data-md': 'true' } : {})}
              >
                {item.markdown != null ? <ChatMarkdown text={item.markdown} /> : item.text}
              </MessageBubble>
            </MessageMeta>
            {failed && (
              <UnsentSendRetry
                onRetry={
                  outboxKey != null && unsentActions !== undefined
                    ? () => unsentActions.retry(outboxKey)
                    : undefined
                }
              />
            )}
          </div>
          {sending && (
            <span role="status" className="sr-only" data-testid="user-msg-sending">
              {t('发送中')}
            </span>
          )}
        </div>
      );
    }
    case 'robot': {
      const copy = robotCopyText(item);
      return (
        <div className={`${AGENT_ROW} ${margin}`} data-row="agent">
          <MessageMeta
            side="coordinator"
            placement="below"
            actions={{ at: item.createdAt, text: copy }}
          >
            <div className={AGENT_TEXT_CLS} data-testid="agent-text">
              {item.markdown != null ? (
                <ChatMarkdown
                  text={item.markdown}
                  fileMessageId={item.workspaceFileLinks === true ? item.id : undefined}
                  filePaths={item.workspaceFilePaths}
                />
              ) : (
                (item.paragraphs ?? []).map((raw, i) => (
                  <Para key={i} para={Array.isArray(raw) ? { segments: raw } : raw} gap={i > 0} />
                ))
              )}
            </div>
          </MessageMeta>
        </div>
      );
    }
    case 'report':
      return (
        <div className={`${AGENT_ROW} ${margin}`} data-row="agent" data-testid="info-report">
          <TranscriptReportCard
            content={item.markdown}
            createdAt={item.createdAt}
            attachmentId={item.attachmentId}
          />
        </div>
      );
    case 'thinking':
      return (
        <div className={`${AGENT_ROW} ${margin}`} data-row="agent">
          <span className="chat-text -mt-px agent-measure min-w-0 text-ui leading-5.5 break-words text-(--foreground)">
            <ThinkingRow text={item.text} />
          </span>
        </div>
      );
    case 'agent-todo':
      return (
        <div className="mt-3.5 agent-measure" data-testid="agent-todo">
          <TaskCard
            live
            items={item.items.map((it) => ({
              state: it.state,
              segments: inlineSegments(it.text),
              blocks: [],
              ...(it.state === 'doing' && item.backgroundRunning !== undefined
                ? { note: t('{n} 个后台任务进行中', { n: item.backgroundRunning }) }
                : {}),
            }))}
          />
        </div>
      );
    case 'bg-tasks':
      return <BackgroundTasks item={item} t={t} />;
    case 'fail':
      return <FailRow item={item} t={t} />;
    case 'streaming':
      if (item.quotaHeld === true || item.blocked === true) {
        const notice =
          item.blocked === true
            ? splitBlockedNotice(t(item.label, item.labelVars))
            : { label: t(item.label, item.labelVars), info: undefined };
        return (
          <div className="my-3" data-row="fail">
            <NoticeLine
              label={notice.label}
              info={notice.info}
              testId={item.quotaHeld === true ? 'transcript-quota-wait' : 'queue-blocked'}
              tone="waiting"
              waiting
              actions={
                item.blocked === true ? <CoordinatorFixLinks kind={item.blockedKind} /> : undefined
              }
            />
          </div>
        );
      }
      return (
        <div className={`${AGENT_ROW} ${margin} [&>*]:max-w-full`} data-row="agent">
          <TaskLiveRow testId="live-row" label={t(item.label, item.labelVars)} />
        </div>
      );
    case 'work':
      return <WorkTrace item={item} defaultExpanded={defaultExpanded} entering={entering} t={t} />;
    case 'review':
      return (
        <div className={`${AGENT_ROW} ${margin}`} data-row="agent">
          <MessageMeta
            side="coordinator"
            placement="below"
            actions={{ at: item.createdAt, text: reviewCopyText(item) }}
          >
            <div className={AGENT_TEXT_CLS} data-testid="agent-text">
              <p className={`${PARA} mb-1.5 flex items-baseline gap-2`}>
                <span
                  className={`chat-review-tag flex-shrink-0 font-semibold ${
                    item.extractionError !== undefined
                      ? 'chat-review-tag--error text-destructive'
                      : 'text-content-secondary'
                  }`}
                >
                  {t(item.extractionError !== undefined ? '判定提取失败' : '审核结论')}
                </span>
                <Segments
                  segments={inlineSegments(item.extractionError ?? item.conclusion)}
                  codeClassName="chat-code"
                />
              </p>
              {item.findings.map((f) => (
                <div key={f.id} className="chat-review-finding mt-3 pl-5">
                  <p className={`${PARA} relative`} data-ordinal={Number.parseInt(f.id, 10) || 0}>
                    <span className="absolute -left-5">{f.id}.</span>
                    <span
                      className={`mr-1.5 font-semibold ${
                        f.severity === 'blocking' ? 'text-destructive' : 'text-content-secondary'
                      }`}
                    >
                      {t(FINDING_SEVERITY_LABEL[f.severity])}
                    </span>
                    <Segments segments={inlineSegments(f.summary)} codeClassName="chat-code" />
                  </p>
                  {f.description !== undefined && f.description !== '' && (
                    <p className={`${PARA} mt-1`}>
                      <Segments
                        segments={inlineSegments(f.description)}
                        codeClassName="chat-code"
                      />
                    </p>
                  )}
                  {(f.file !== undefined || f.line !== undefined) && (
                    <p className={`${PARA} mt-1 text-meta text-content-secondary`}>
                      <Segments
                        segments={inlineSegments(
                          `\`${f.file ?? ''}${f.line !== undefined ? `:${f.line}` : ''}\``,
                        )}
                        codeClassName="chat-code"
                      />
                    </p>
                  )}
                  {f.suggestion !== undefined && f.suggestion !== '' && (
                    <p className={`${PARA} mt-1 text-content-secondary`}>
                      <Segments
                        segments={inlineSegments(t('建议：{body}', { body: f.suggestion }))}
                        codeClassName="chat-code"
                      />
                    </p>
                  )}
                </div>
              ))}
            </div>
          </MessageMeta>
        </div>
      );
    case 'verify':
      return (
        <div className={`${AGENT_ROW} ${margin}`} data-row="agent">
          <MessageMeta
            side="coordinator"
            placement="below"
            actions={{ at: item.createdAt, text: verifyCopyText(item) }}
          >
            <div className={AGENT_TEXT_CLS} data-testid="agent-text">
              <p className={`${PARA} mb-1.5 flex items-baseline gap-2`}>
                <span
                  className={`chat-review-tag flex-shrink-0 font-semibold ${
                    item.passed && item.extractionError === undefined
                      ? 'text-content-secondary'
                      : 'text-destructive'
                  }`}
                >
                  {t(
                    item.extractionError !== undefined
                      ? '判定提取失败'
                      : item.passed
                        ? '验证通过'
                        : '验证未通过',
                  )}
                </span>
                <Segments
                  segments={inlineSegments(item.extractionError ?? item.conclusion)}
                  codeClassName="chat-code"
                />
              </p>
              {item.evidence.map((e) => (
                <p
                  key={e.path}
                  className={`${PARA} mt-1 text-meta text-content-secondary`}
                  data-testid="verify-evidence"
                >
                  <Segments
                    segments={inlineSegments(
                      e.note !== undefined ? `\`${e.path}\` ${e.note}` : `\`${e.path}\``,
                    )}
                    codeClassName="chat-code"
                  />
                </p>
              ))}
            </div>
          </MessageMeta>
        </div>
      );
  }
}

function FailRow({ item, t }: { item: Extract<TranscriptItem, { kind: 'fail' }>; t: TFunc }) {
  const lines = [
    item.body === '' ? '' : t(item.body, item.bodyVars),
    failFactsText(item.facts, t),
  ].filter((line) => line !== '');
  const reason = t(item.label, item.labelVars);
  return (
    <div className="my-3" data-row="fail">
      <NoticeLine
        label={
          item.schedule === undefined
            ? reason
            : joinMeta([reason, t(item.schedule.key, item.schedule.vars)])
        }
        testId="transcript-fail"
        tone={item.schedule === undefined ? 'danger' : 'waiting'}
        waiting={item.schedule !== undefined}
        detail={{ lines, raw: item.raw }}
      />
    </div>
  );
}

const PR_WAKE_REASON_LABELS = {
  ci: 'CI 检查未通过',
  conflict: '分支冲突',
  review: '评审意见',
  queue: '合并队列未就绪',
} as const;

function stepPromptLine(origin: StepPromptOrigin, t: TFunc): string {
  switch (origin.kind) {
    case 'ci-fix': {
      const vars = { round: origin.round, max: origin.roundsMax };
      return origin.trigger === 'pre-push'
        ? t('CI 修复第 {round}/{max} 轮：推送前检查未通过', vars)
        : t('CI 修复第 {round}/{max} 轮：CI 检查未通过', vars);
    }
    case 'merge-conflict':
      return t('解冲突第 {round}/{max} 轮：PR 与默认分支冲突', {
        round: origin.round,
        max: origin.roundsMax,
      });
    case 'pr-wake':
      return t('PR 唤醒：{reasons}', {
        reasons: origin.reasons.map((reason) => t(PR_WAKE_REASON_LABELS[reason])).join('、'),
      });
    case 'first-task':
      return t('任务开始：第一步的指令');
    case 'restart':
      return t('按反馈重启，继续本任务');
    case 'rework':
      return t('按反馈返工，继续本会话');
    case 'replan':
      return t('方案被驳回，重新规划');
    case 'plan-rewrite':
      return t('方案文件需要补齐');
    case 'continue':
      return t('问题已回答，继续本轮');
  }
}

function StepPromptRow({
  item,
  t,
}: {
  item: Extract<TranscriptItem, { kind: 'step-prompt' }>;
  t: TFunc;
}) {
  const log = item.origin.kind === 'ci-fix';
  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'prose' | 'raw'>(() => (log ? 'raw' : 'prose'));
  const [decisionsOpen, setDecisionsOpen] = useState(false);
  const copy = useCopyWithToast();
  const parsed = splitRetryLessonsBlock(item.raw);
  const lessonsOnly = parsed.lessonsBlock !== null && parsed.remainingText === '';
  const headline = lessonsOnly
    ? t('{n} 条上一轮教训已折叠', { n: parsed.lessons.length || 1 })
    : stepPromptLine(item.origin, t);
  const prompt = parseStepPrompt(item.raw);
  return (
    <div className="mt-5">
      <NoticeLine
        layout="separator"
        testId="transcript-step-prompt"
        detail={
          parsed.lessons.length > 0
            ? { lines: parsed.lessons, raw: parsed.lessonsBlock ?? item.raw }
            : undefined
        }
        detailTestId="retry-lessons-raw"
        actions={
          !lessonsOnly ? (
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={open}
              className={NOTICE_ACTION_CLS}
              onClick={() => setOpen((value) => !value)}
            >
              {log
                ? t(open ? '收起原始日志' : '查看原始日志')
                : t(open ? '收起完整指令' : '查看完整指令')}
            </Button>
          ) : undefined
        }
      >
        {headline}
      </NoticeLine>
      {!lessonsOnly && (
        <Disclosure open={open} contentClassName="pt-2">
          <div
            data-testid="step-prompt-raw"
            className="overflow-hidden rounded-lg bg-card shadow-(--edge-ring)"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
              <div className="flex min-w-0 items-center gap-2">
                {prompt.titleAuthor !== null ? (
                  <Badge variant="secondary" className="font-normal text-content-secondary">
                    {t(prompt.titleAuthor === 'coordinator' ? 'Coordinator 命名' : '执行机命名')}
                  </Badge>
                ) : (
                  <span className="text-caption text-content-secondary">
                    {t(log ? '原始日志' : '完整指令')}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <SegmentedTabs
                  value={viewMode}
                  label={t('显示方式')}
                  onChange={setViewMode}
                  options={[
                    { value: 'prose', label: t('阅读'), testId: 'step-prompt-mode-prose' },
                    { value: 'raw', label: t('原文'), testId: 'step-prompt-mode-raw' },
                  ]}
                />
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-content-tertiary pointer-coarse:size-11"
                  aria-label={t('复制')}
                  title={t('复制')}
                  onClick={() => copy(prompt.raw)}
                >
                  <Copy className="size-4" />
                </Button>
              </div>
            </div>
            <div className="max-h-72 overflow-y-auto px-3.5 py-3">
              {viewMode === 'raw' ? (
                <pre
                  translate="no"
                  className="m-0 font-mono text-code whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
                >
                  {prompt.raw}
                </pre>
              ) : (
                <div className="flex flex-col gap-3">
                  {prompt.blocks.length === 0 && prompt.decisions.length === 0 && (
                    <p className="m-0 font-sans text-ui whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                      {prompt.title ?? prompt.raw}
                    </p>
                  )}
                  {prompt.blocks.map((block, index) =>
                    block.kind === 'quote' ? (
                      <blockquote
                        key={index}
                        className="m-0 border-l-2 border-border pl-3 font-sans text-ui whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
                      >
                        {block.text}
                      </blockquote>
                    ) : block.kind === 'code' ? (
                      <pre
                        key={index}
                        translate="no"
                        className="m-0 font-mono text-code whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
                      >
                        {block.text}
                      </pre>
                    ) : (
                      <p
                        key={index}
                        className="m-0 font-sans text-ui whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
                      >
                        {block.text}
                      </p>
                    ),
                  )}
                  {prompt.decisions.length > 0 && (
                    <Collapsible
                      open={decisionsOpen}
                      onOpenChange={setDecisionsOpen}
                      className="border-t border-border/60 pt-2.5"
                    >
                      <CollapsibleTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid="step-prompt-decisions-toggle"
                            className="h-7 gap-1 px-1.5 text-caption font-medium text-content-secondary hover:text-foreground pointer-coarse:h-11"
                          />
                        }
                      >
                        <ChevronRight
                          aria-hidden="true"
                          className={cn(
                            'size-4 transition-transform duration-(--dur-fast) ease-(--ease-out-strong) motion-reduce:transition-none',
                            decisionsOpen && 'rotate-90',
                          )}
                        />
                        {t('已定决策（{n} 条）', { n: prompt.decisions.length })}
                      </CollapsibleTrigger>
                      <CollapsibleContent className="mt-2 flex flex-col gap-2 pl-2">
                        {prompt.decisions.map((dec, index) => (
                          <div
                            key={dec.requestId ?? index}
                            className={cn(
                              'flex flex-col gap-0.5 text-meta text-content-secondary [overflow-wrap:anywhere]',
                              index > 0 && 'border-t border-border/60 pt-2',
                            )}
                          >
                            <div>
                              <span className="font-medium text-foreground">{t('问：')}</span>
                              <span className="whitespace-pre-wrap">{dec.question}</span>
                            </div>
                            <div>
                              <span className="font-medium text-foreground">{t('定：')}</span>
                              <span className="whitespace-pre-wrap">{dec.answer}</span>
                            </div>
                          </div>
                        ))}
                      </CollapsibleContent>
                    </Collapsible>
                  )}
                </div>
              )}
            </div>
          </div>
        </Disclosure>
      )}
    </div>
  );
}

function robotCopyText(item: Extract<TranscriptItem, { kind: 'robot' }>): string {
  if (item.markdown != null) return item.markdown;
  return (item.paragraphs ?? [])
    .map((raw) => (Array.isArray(raw) ? raw : raw.segments).map((seg) => seg.text).join(''))
    .join('\n\n');
}

function reviewCopyText(item: Extract<TranscriptItem, { kind: 'review' }>): string {
  return [
    item.extractionError ?? item.conclusion,
    ...item.findings.map((f) => `${f.id}. (${f.severity}) ${f.summary}`),
  ].join('\n');
}

function verifyCopyText(item: Extract<TranscriptItem, { kind: 'verify' }>): string {
  return [
    item.extractionError ?? `${item.passed ? 'PASS' : 'FAIL'} ${item.conclusion}`,
    ...item.evidence.map((e) => (e.note !== undefined ? `${e.path} — ${e.note}` : e.path)),
  ].join('\n');
}

function EnteringItem({
  enter,
  afterAgent,
  messageId,
  children,
}: {
  enter: boolean;
  afterAgent: boolean;
  messageId: string | undefined;
  children: ReactNode;
}) {
  const [entered] = useState(enter);
  const cls = [entered ? 'row-enter' : '', afterAgent ? 'mt-3' : ''].filter(Boolean).join(' ');
  return (
    <MessageScrollerItem
      messageId={messageId}
      style={SCROLLER_ITEM_STYLE}
      className={cls === '' ? undefined : cls}
    >
      {children}
    </MessageScrollerItem>
  );
}

export function Transcript({ transcript, result, unsentActions }: TranscriptProps) {
  const { t, locale } = useI18n();
  const previous = useRef<{ live: boolean; ids: Set<string> }>({ live: false, ids: new Set() });
  const live = transcript.some(
    (item) => item.kind === 'streaming' || (item.kind === 'work' && item.running === true),
  );
  const workItems = transcript.filter((item) => item.kind === 'work');
  const entering = new Set<string>();
  const ids = new Set<string>();
  for (const item of workItems) {
    for (const step of item.steps) {
      ids.add(step.id);
      if (
        live &&
        previous.current.live &&
        previous.current.ids.size > 0 &&
        !previous.current.ids.has(step.id)
      )
        entering.add(step.id);
    }
  }
  const rowIds = new Set(
    transcript.flatMap((item) => {
      const id = item.kind === 'user' ? (item.outboxKey ?? item.id) : 'id' in item ? item.id : null;
      return id != null ? [id] : [];
    }),
  );
  const seenRows = useRef<Set<string> | null>(null);
  const enteringRows = new Set(
    seenRows.current === null ? [] : [...rowIds].filter((id) => !seenRows.current?.has(id)),
  );
  useEffect(() => {
    previous.current = { live, ids };
    seenRows.current = rowIds;
  });
  const lastUserId =
    transcript
      .flatMap((item) => {
        if (item.kind !== 'user') return [];
        const id = item.outboxKey ?? item.id;
        return id != null ? [id] : [];
      })
      .at(-1) ?? null;
  const shownBefore = useRef({ lastUserId, rows: transcript.length });
  const [enteringUser, setEnteringUser] = useState<string | null>(null);
  useEffect(() => {
    const before = shownBefore.current;
    shownBefore.current = { lastUserId, rows: transcript.length };
    if (before.lastUserId !== lastUserId && before.rows > 0) setEnteringUser(lastUserId);
  }, [lastUserId, transcript.length]);
  const tailItem = transcript.at(-1);
  const hasLiveTail =
    tailItem?.kind === 'streaming' || (tailItem?.kind === 'work' && tailItem.running === true);
  const resultAt = hasLiveTail ? transcript.length - 1 : transcript.length;
  const rows = transcript.map((item, index) => {
    const stableId =
      item.kind === 'user' ? (item.outboxKey ?? item.id) : 'id' in item ? item.id : undefined;
    const key = stableId ?? (item.kind === 'user' ? `user-${index}` : undefined);
    const messageId = ('id' in item ? item.id : undefined) ?? key;
    const prev = transcript[index - 1];
    const afterAgent =
      hasMessageMeta(prev) &&
      !ROW_MARGIN_KINDS.has(item.kind) &&
      !(item.kind === 'streaming' && item.quotaHeld !== true);
    return (
      <EnteringItem
        key={key ?? index}
        messageId={messageId}
        enter={stableId !== undefined && enteringRows.has(stableId)}
        afterAgent={afterAgent}
      >
        {needsSectionSeparator(item, prev) && <Separator className="mt-5 bg-border/60" />}
        <Row
          item={item}
          prev={prev}
          next={transcript[index + 1]}
          t={t}
          locale={locale}
          defaultExpanded={item.kind === 'work' && item.expanded === true}
          entering={entering}
          enteringUser={enteringUser}
          {...(unsentActions !== undefined ? { unsentActions } : {})}
        />
      </EnteringItem>
    );
  });

  return (
    <>
      {rows.slice(0, resultAt)}
      {result != null && (
        <MessageScrollerItem key="transcript-result" style={SCROLLER_ITEM_STYLE}>
          {result}
        </MessageScrollerItem>
      )}
      {rows.slice(resultAt)}
    </>
  );
}
