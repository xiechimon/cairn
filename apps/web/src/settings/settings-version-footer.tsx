import { useServerVersion } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useDesktopUpdateControl } from '../board/desktop-update.js';
import { formatServerVersion } from '../board/remote-update-bar.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';

export function SettingsVersionFooter() {
  const { t } = useI18n();
  const { live } = useLiveData();
  const serverVersion = useServerVersion(live);
  const desktopUpdate = useDesktopUpdateControl();
  const showDesktopUpdate = desktopUpdate.bridge !== null;

  if (!live && !showDesktopUpdate) return null;

  const desktopActionLabel =
    desktopUpdate.state.status === 'available' || desktopUpdate.state.status === 'ready'
      ? t('立即更新')
      : desktopUpdate.state.status === 'error' || desktopUpdate.state.status === 'offline'
        ? t('重试')
        : t('检查更新');

  return (
    <div data-testid="account-about" className="flex flex-col gap-1.5">
      {live && (
        <span
          className="min-w-0 truncate font-mono text-caption text-content-secondary tabular-nums"
          data-testid="server-version"
          aria-busy={serverVersion.isPending ? 'true' : 'false'}
        >
          {serverVersion.isPending
            ? '\u00A0'
            : formatServerVersion(
                serverVersion.data?.version ?? null,
                serverVersion.data?.commit ?? null,
                t,
              )}
        </span>
      )}
      {showDesktopUpdate && (
        <div
          data-testid="account-desktop-update-row"
          data-status={desktopUpdate.state.status}
          className="flex flex-wrap items-center justify-between gap-1.5"
        >
          <span
            className="min-w-0 flex-auto text-caption text-content-secondary tabular-nums"
            data-testid="account-desktop-update-status"
          >
            {desktopUpdate.view.label}
          </span>
          {desktopUpdate.state.status !== 'unsupported' && (
            <Button
              variant="outline"
              size="xs"
              className="flex-none pointer-coarse:min-h-11"
              data-testid="account-desktop-update-action"
              disabled={desktopUpdate.view.busy}
              title={
                desktopUpdate.state.status === 'error' ? desktopUpdate.state.message : undefined
              }
              onClick={() => void desktopUpdate.triggerUpdate()}
            >
              {desktopActionLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
