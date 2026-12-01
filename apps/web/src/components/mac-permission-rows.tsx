import type { HostPermissions } from '@cairn/shared';
import { useI18n } from '../i18n/provider.js';
import { SettingsCard, SettingsRow } from './settings-list.js';
import { Button } from './ui/button.js';

export type MacPermissionId = 'screenRecording' | 'accessibility';

export const MAC_PERMISSION_IDS: readonly MacPermissionId[] = ['screenRecording', 'accessibility'];

const SETTLED = new Set(['granted', 'not_required']);

export function macPermissionGranted(
  permissions: HostPermissions | null | undefined,
  id: MacPermissionId,
): boolean {
  return permissions != null && SETTLED.has(permissions[id]);
}

export function macPermissionsComplete(permissions: HostPermissions | null | undefined): boolean {
  return MAC_PERMISSION_IDS.every((id) => macPermissionGranted(permissions, id));
}

export function MacPermissionRows({
  permissions,
  onOpen,
  openDisabled = false,
}: {
  permissions: HostPermissions | null | undefined;
  onOpen?: (() => void) | undefined;
  openDisabled?: boolean;
}) {
  const { t } = useI18n();
  const labels: Record<MacPermissionId, string> = {
    screenRecording: t('屏幕录制'),
    accessibility: t('辅助功能'),
  };
  return (
    <SettingsCard>
      {MAC_PERMISSION_IDS.map((id) => {
        const granted = macPermissionGranted(permissions, id);
        return (
          <SettingsRow
            key={id}
            testId={`mac-permission-${id}`}
            dataStatus={granted ? 'granted' : 'missing'}
            label={labels[id]}
          >
            <span role="status" className="text-meta text-content-secondary whitespace-nowrap">
              {granted ? t('已授权') : t('未授权')}
            </span>
            {!granted && (onOpen !== undefined || openDisabled) && (
              <Button
                variant="outline"
                size="sm"
                data-testid={`mac-permission-open-${id}`}
                disabled={onOpen === undefined}
                className="pointer-coarse:h-11"
                onClick={onOpen}
              >
                {t('打开系统设置')}
              </Button>
            )}
          </SettingsRow>
        );
      })}
    </SettingsCard>
  );
}
