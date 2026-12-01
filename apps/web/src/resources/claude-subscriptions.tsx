import type { CreateClaudeSubscription } from '@cairn/shared';
import { useState } from 'react';
import { InfoTip } from '../components/info-tip.js';
import { SignInView } from '../components/sign-in-view.js';
import { useI18n } from '../i18n/provider.js';
import { CliSubscriptionDialog } from './cli-subscription-dialog.js';

const SETUP_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

export function AddClaudeSubscriptionDialog({
  onClose,
  onCreate,
  pending,
  error,
  reloginTarget,
}: {
  onClose: () => void;
  onCreate: (body: CreateClaudeSubscription) => void;
  pending: boolean;
  error: boolean;
  reloginTarget?: { id: string; label: string };
}) {
  const { t } = useI18n();
  const [label, setLabel] = useState(reloginTarget?.label ?? t('Claude 订阅'));
  const [token, setToken] = useState('');
  return (
    <CliSubscriptionDialog
      title={reloginTarget !== undefined ? t('重新登录 Claude') : t('添加 Claude 订阅')}
      onClose={onClose}
      primary={{
        label: t('保存'),
        disabled: pending || !label.trim() || !token.trim(),
        onClick: () =>
          onCreate({
            label: label.trim(),
            token: token.trim(),
            expiresAt: Date.now() + SETUP_TOKEN_LIFETIME_MS,
          }),
      }}
      topContent={
        <SignInView
          instruction={t('在你的电脑上运行这条命令，把输出的 token 粘贴到下方。')}
          code={{ value: 'claude setup-token' }}
        />
      }
      introContent={
        <p>
          {t('Coordinator 和任务都会用这个订阅。保存后无法再查看。')}{' '}
          <InfoTip info={t('不用再配 API key，Token 加密保存')} />
        </p>
      }
      {...(reloginTarget === undefined
        ? {
            labelField: {
              id: 'subscription-label',
              testId: 'subscription-label',
              label: t('名称'),
              value: label,
              onChange: setLabel,
            },
          }
        : {})}
      tokenField={{
        id: 'subscription-token',
        testId: 'subscription-token',
        fieldLabel: 'Token',
        intro: null,
        value: token,
        onChange: setToken,
      }}
      error={error}
    />
  );
}
