import { cn } from 'cn';
import type { ReactNode } from 'react';
import { SettingsCard, SettingsRow, SettingsSection } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import type { WebRtcConnectionStatus } from '../lib/webrtc-recovery.js';

export function webrtcStatusLabel(status: WebRtcConnectionStatus, t: TFunc): string {
  switch (status) {
    case 'online':
      return t('在线');
    case 'connecting':
      return t('正在连接');
    case 'error':
      return t('无法连接');
    case 'offline':
      return t('离线');
  }
}

function statusDotClass(status: WebRtcConnectionStatus): string {
  switch (status) {
    case 'online':
      return 'bg-running';
    case 'connecting':
      return 'bg-pebble-waiting';
    case 'error':
      return 'bg-destructive';
    case 'offline':
      return 'bg-content-dim';
  }
}

function statusTextClass(status: WebRtcConnectionStatus): string {
  switch (status) {
    case 'online':
      return 'text-running-text';
    case 'error':
      return 'text-destructive';
    case 'connecting':
    case 'offline':
      return 'text-content-tertiary';
  }
}

export function WebRtcDirectSection({
  status,
  statusDetail,
  onToggleHost,
  action,
}: {
  status: WebRtcConnectionStatus;
  statusDetail?: string;
  onToggleHost?: () => void;
  action?: ReactNode;
}) {
  const { t } = useI18n();
  const active = status === 'online' || status === 'connecting';
  return (
    <SettingsSection
      title={t('点对点直连')}
      testId="webrtc-remote-section"
      action={action}
      className="mt-4"
    >
      <SettingsCard>
        <SettingsRow label={t('连接状态')} testId="webrtc-status-row">
          <span
            data-testid="webrtc-status-label"
            data-status={status}
            title={statusDetail}
            className={cn('inline-flex items-center gap-1.5 text-meta', statusTextClass(status))}
          >
            <span
              aria-hidden
              className={cn('size-1.5 flex-none rounded-full', statusDotClass(status))}
            />
            {webrtcStatusLabel(status, t)}
          </span>
          {onToggleHost !== undefined && (
            <Button
              size="sm"
              variant="outline"
              className="pointer-coarse:h-11"
              data-testid="webrtc-toggle-host"
              onClick={onToggleHost}
            >
              {active ? t('断开') : status === 'error' ? t('重试') : t('开启直连')}
            </Button>
          )}
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
