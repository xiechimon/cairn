import { createContext, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import {
  type TurnErrorCopy,
  type TurnErrorFacts,
  type TurnFailureAction,
  turnErrorCopy,
} from '../api/mappers.js';
import { canUpdateDesktop, updateDesktopNow } from '../board/desktop-update.js';
import { ModelChoices } from '../board/model-choice-chips.js';
import { PANE_PARAM } from '../board/work-panel.js';
import {
  NOTICE_ACTION_CLS,
  NOTICE_ROW_TEXT_CLS,
  type NoticeDetail,
  NoticeLine,
} from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { Spinner } from '../components/ui/spinner.js';
import type { QueueWait } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import { RunTraceLink } from '../runs/run-trace-link.js';
import { settingsHref } from '../settings/settings-href.js';

export const ON_MAC = typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent);

const ACTION_LABELS: Record<TurnFailureAction, string> = {
  update: '更新 Cairn',
  retry: '重试',
  continue: '继续',
  swap: '换 Coordinator 模型',
  pick: '选 Coordinator 模型',
  provider: '检查 {provider}',
  key: '重新填写 API key',
  settings: '打开模型设置',
};

function actionHref(action: TurnFailureAction, error: TurnErrorFacts): string | null {
  if (action === 'swap' || action === 'pick') return COORDINATOR_ROUTING_HREF;
  if (action === 'provider' || action === 'key')
    return error.providerId === undefined
      ? settingsHref('routing')
      : `${settingsHref('routing')}?item=provider:${error.providerId}`;
  if (action === 'settings') return settingsHref('routing');
  return null;
}

function translatedCopy(copy: TurnErrorCopy, t: TFunc) {
  const vars = { ...copy.vars, provider: copy.vars.provider || t('该服务商') };
  return { title: t(copy.title, vars), why: t(copy.why, vars), vars };
}

function detailOf(
  copy: TurnErrorCopy,
  text: ReturnType<typeof translatedCopy>,
  error: TurnErrorFacts,
  t: TFunc,
): NoticeDetail {
  const why =
    copy.kind === 'unknown' ? t('请重试；如果持续出现，请复制下方错误并联系支持。') : text.why;
  return { lines: [text.title, why], raw: error.message };
}

export function turnErrorDetail(error: TurnErrorFacts, t: TFunc): NoticeDetail {
  const copy = turnErrorCopy(error, ON_MAC);
  return detailOf(copy, translatedCopy(copy, t), error, t);
}

export function failureCardNotice(error: TurnErrorFacts, t: TFunc) {
  const copy = turnErrorCopy(error, ON_MAC);
  const text = translatedCopy(copy, t);
  return {
    kind: copy.kind,
    actions: copy.actions,
    vars: text.vars,
    title: text.title,
    why: text.why,
    detail: detailOf(copy, text, error, t),
  };
}

export const CardFailureContext = createContext<string | null>(null);

export function TurnFailureCard({
  error,
  runId,
  className,
  onRetry,
  retrying = false,
  onDismiss,
  thread = null,
}: {
  error: TurnErrorFacts;
  runId: string | null;
  className: string;
  onRetry?: (() => void) | undefined;
  retrying?: boolean;
  onDismiss: () => void;
  thread?: { teamId: string; threadId: string } | null;
}) {
  const { t } = useI18n();
  const notice = failureCardNotice(error, t);
  const choiceScope = thread === null ? null : { kind: 'chief' as const, ...thread };
  const actions = notice.actions.filter((action) =>
    action === 'update'
      ? canUpdateDesktop()
      : (action !== 'retry' && action !== 'continue') || onRetry !== undefined,
  );
  return (
    <div
      role="status"
      aria-live="assertive"
      data-testid="chief-turn-error-card"
      data-kind={notice.kind}
      className={className}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onDismiss();
      }}
    >
      <NoticeLine
        layout="plain"
        tone="danger"
        className="flex-wrap gap-y-1"
        contentClassName="flex-none"
        label={notice.title}
        info={notice.why}
        detail={runId === null ? notice.detail : undefined}
        detailTestId="chief-turn-error-raw"
        actions={
          <>
            {actions.map((action, n) => {
              const href = actionHref(action, error);
              const label = t(ACTION_LABELS[action], notice.vars);
              const pending = retrying && action === 'retry';
              const look =
                n === 0
                  ? {
                      variant: 'default' as const,
                      className: 'h-6 flex-none px-2 pointer-coarse:h-11',
                    }
                  : { variant: 'ghost' as const, className: NOTICE_ACTION_CLS };
              return href === null ? (
                <Button
                  key={action}
                  size="sm"
                  {...look}
                  data-testid={action === 'update' ? 'chief-turn-update' : 'chief-turn-retry'}
                  data-pending={pending ? 'true' : undefined}
                  aria-busy={pending || undefined}
                  disabled={pending}
                  onClick={action === 'update' ? () => void updateDesktopNow() : onRetry}
                >
                  {pending ? (
                    <>
                      <Spinner className="size-3.5" />
                      {t('重试中…')}
                    </>
                  ) : (
                    label
                  )}
                </Button>
              ) : (
                <Button key={action} size="sm" {...look} render={<Link to={href} />}>
                  {label}
                </Button>
              );
            })}
            {choiceScope !== null && (
              <ModelChoices
                scope={choiceScope}
                stopKey={`${runId ?? ''}|${error.message}`}
                className={NOTICE_ACTION_CLS}
              />
            )}
            {runId !== null && <RunTraceLink runId={runId} />}
            <Button
              variant="ghost"
              size="sm"
              data-testid="chief-turn-error-card-dismiss"
              className={NOTICE_ACTION_CLS}
              onClick={onDismiss}
            >
              {t('收起')}
            </Button>
          </>
        }
      />
    </div>
  );
}

export function QueueWaitCard({
  wait,
  className,
  onDismiss,
  onSwitchMachine,
  switching,
}: {
  wait: QueueWait;
  className: string;
  onDismiss: () => void;
  onSwitchMachine?: (stepId: string, machineId: string) => void;
  switching?: boolean;
}) {
  const { t } = useI18n();
  const computer = wait.kind === 'no-computer';
  const alternates = computer ? [] : (wait.alternateMachines ?? []);
  const primaryAlt = wait.stepId !== undefined ? alternates[0] : undefined;
  const canSwitch = primaryAlt !== undefined && onSwitchMachine !== undefined;
  const title = computer
    ? t('Coordinator 的电脑尚未就绪')
    : wait.machine !== undefined
      ? t('执行机 {machine} 离线', { machine: wait.machine })
      : t('执行机离线');
  const why = computer
    ? t('这一步需要电脑，但暂无可用的电脑。打开执行机面板启动它，就绪后本轮会自动继续。')
    : wait.lockReason === 'local-project'
      ? t('此项目文件夹仅在该执行机本地。确认电脑已开机、Cairn 正在运行，上线后本轮会自动继续。')
      : canSwitch
        ? t('这一步正在等该执行机恢复，也可以直接切换到另一台在线执行机继续。')
        : t(
            '这一步要在执行机上运行，但它当前离线。确认电脑已开机、Cairn 正在运行，执行机上线后本轮会自动继续。',
          );
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="chief-queue-wait-card"
      data-kind={wait.kind}
      className={className}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onDismiss();
      }}
    >
      <NoticeLine
        layout="plain"
        tone="waiting"
        icon={null}
        contentClassName={NOTICE_ROW_TEXT_CLS}
        label={`${title} · ${computer ? t('就绪后自动继续') : t('上线后自动继续')}`}
        info={why}
        actions={
          <>
            {canSwitch && wait.stepId !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                disabled={switching}
                className={NOTICE_ACTION_CLS}
                data-testid="chief-queue-switch-machine"
                onClick={() => {
                  if (wait.stepId !== undefined) onSwitchMachine(wait.stepId, primaryAlt.machineId);
                }}
              >
                {t('改在 {machine} 继续', { machine: primaryAlt.name })}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className={NOTICE_ACTION_CLS}
              render={
                <Link to={computer ? `/app?${PANE_PARAM}=machines` : settingsHref('machines')} />
              }
            >
              {computer ? t('打开电脑') : t('查看执行机')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="chief-queue-wait-card-dismiss"
              className={NOTICE_ACTION_CLS}
              onClick={onDismiss}
            >
              {t('收起')}
            </Button>
          </>
        }
      />
    </div>
  );
}
