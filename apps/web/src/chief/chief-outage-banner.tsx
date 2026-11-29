import { formatModelDisplayName } from '@cairn/shared';
import { Info, WifiOff } from 'lucide-react';
import { formatRetryWhen } from '../board/retry-copy.js';
import {
  NOTICE_ACTION_CLS,
  NOTICE_ROW_TEXT_CLS,
  NoticeLine,
} from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import type { ChiefContent } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

export const BANNER_CLS =
  'mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-chat flex-none items-start gap-2 rounded-(--radius-card) bg-card px-3 py-2.5 text-meta leading-5 text-(--text-secondary) inset-ring-1 inset-ring-border';

export const NOTICE_WRAP_CLS = 'mx-auto mb-2 w-[calc(100%-2rem)] max-w-chat flex-none';

function outageWhy(
  outage: NonNullable<ChiefContent['outage']>,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const model = outage.model;
  switch (outage.reason) {
    case 'quota':
      return model == null
        ? t('Coordinator 用的模型额度已用完')
        : t('Coordinator 用的模型 {model} 额度已用完', { model });
    case 'capacity':
      return model == null
        ? t('Coordinator 用的模型暂时过载')
        : t('Coordinator 用的模型 {model} 暂时过载', { model });
    case 'subscription':
      return model == null
        ? t('Coordinator 使用的订阅已过期或未授权')
        : t('Coordinator 用的模型 {model} 订阅已过期或未授权', { model });
    case 'runner-offline':
      return t('运行 Coordinator 的执行机当前离线');
  }
}

export function ChiefOutageBanner({
  outage,
  onSettings,
  className,
}: {
  outage: NonNullable<ChiefContent['outage']>;
  onSettings?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const { t } = useI18n();
  const waitsForRecovery = outage.reason === 'subscription' || outage.reason === 'runner-offline';
  const time = outage.retryAt != null ? formatRetryWhen(outage.retryAt) : null;
  const when = waitsForRecovery
    ? t('恢复后自动继续')
    : time !== null
      ? t('{time} 自动再试', { time })
      : t('恢复时间还不确定');
  const whenLong = waitsForRecovery
    ? t('恢复后会自动继续')
    : time !== null
      ? t('{time} 会自动再试', { time })
      : t('恢复时间还不确定');
  return (
    <div className={className ?? NOTICE_WRAP_CLS}>
      <NoticeLine
        layout="plain"
        tone="waiting"
        icon={null}
        live
        testId="chief-outage"
        contentClassName={NOTICE_ROW_TEXT_CLS}
        label={`${t('Coordinator 暂时不可用')} · ${when}`}
        info={t('{why}，{when}。任务照常运行；你的消息已保存，恢复后按顺序处理。', {
          why: outageWhy(outage, t),
          when: whenLong,
        })}
        actions={
          onSettings != null && (
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('给 Coordinator 换模型')}
              className={NOTICE_ACTION_CLS}
              onClick={onSettings}
            >
              {t('换模型')}
            </Button>
          )
        }
      />
    </div>
  );
}

export function ChiefFallbackBanner({
  model,
  onSettings,
}: {
  model: string;
  onSettings?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const label = formatModelDisplayName(model);
  return (
    <div className={NOTICE_WRAP_CLS}>
      <NoticeLine
        layout="plain"
        tone="waiting"
        live
        icon={Info}
        testId="chief-fallback-banner"
        contentClassName={NOTICE_ROW_TEXT_CLS}
        label={t('本次用备用模型 {model} 回复', { model: label })}
        info={t('Coordinator 的主模型暂时不可用，本次改用备用模型 {model} 回复，判断可能不够准确', {
          model: label,
        })}
        actions={
          onSettings != null && (
            <Button variant="ghost" size="sm" className={NOTICE_ACTION_CLS} onClick={onSettings}>
              {t('换模型')}
            </Button>
          )
        }
      />
    </div>
  );
}

export function ChiefConnectionBanner({
  phase = 'reconnecting',
  onRetry,
}: {
  phase?: 'reconnecting' | 'long-outage';
  onRetry?: (() => void) | undefined;
} = {}) {
  const { t } = useI18n();
  const longOutage = phase === 'long-outage';
  return (
    <div className={`${NOTICE_WRAP_CLS} pointer-events-auto`}>
      <NoticeLine
        layout="plain"
        tone="waiting"
        live
        icon={WifiOff}
        testId="connection-lost"
        className="rounded-(--radius-card) bg-card px-3 py-1.5 shadow-(--e1) inset-ring-1 inset-ring-border"
        contentClassName={NOTICE_ROW_TEXT_CLS}
        label={longOutage ? t('无法连接服务器') : t('连接断开，正在重连…')}
        info={
          longOutage
            ? t('草稿已保留，恢复连接后自动继续。')
            : t('草稿已保留，恢复连接前消息暂不发送。')
        }
        actions={
          onRetry !== undefined ? (
            <Button
              variant="ghost"
              size="sm"
              className={NOTICE_ACTION_CLS}
              data-testid="connection-retry"
              onClick={onRetry}
            >
              {t('立即重试')}
            </Button>
          ) : undefined
        }
      />
    </div>
  );
}
