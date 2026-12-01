import { BRAND } from '@cairn/shared';
import { Laptop, Monitor, Settings } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useLiveData } from '../api/provider.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { SeededAvatar } from '../components/ui/seeded-avatar.js';
import { Separator } from '../components/ui/separator.js';
import { toastError } from '../components/ui/toaster.js';
import { type DesktopHostStatus, desktopHost } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';

const ACCOUNT_AVATAR_CLS = 'size-5 flex-none';
const POPOVER_AVATAR_CLS = 'size-8 flex-none';
const MENU_ICON_CLS = 'size-4 flex-none text-muted-foreground';

export interface AccountHostRow {
  id: string;
  label: string;
  active: boolean;
  local: boolean;
  switchable: boolean;
}

export interface SidebarAccountPanelProps {
  displayName: string;
  avatarSrc: string | null | undefined;
  onRemoteHost: boolean;
  desktopHostAvailable: boolean;
  hosts?: readonly AccountHostRow[];
  switchingHost: boolean;
  onAccountSettings: () => void;
  onSwitchHost?: (id: string) => void;
}

export function SidebarAccountPanel(props: SidebarAccountPanelProps) {
  const { t } = useI18n();
  const {
    displayName,
    avatarSrc,
    onRemoteHost,
    desktopHostAvailable,
    hosts,
    switchingHost,
    onAccountSettings,
    onSwitchHost,
  } = props;
  return (
    <>
      <div className="flex items-center gap-2 px-1.5 py-1.5">
        <SeededAvatar
          className={POPOVER_AVATAR_CLS}
          name={displayName}
          src={avatarSrc}
          fallback="/avatar-user.png"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-ui font-medium text-foreground">{displayName}</span>
          </div>
          <p
            className="truncate text-xs text-muted-foreground"
            data-testid="sidebar-account-subtitle"
          >
            {t('本机模式')}
          </p>
        </div>
      </div>
      <Separator className="my-1.5" />
      {desktopHostAvailable && hosts !== undefined && hosts.length > 1 && (
        <>
          <div className="flex flex-col gap-1" data-testid="account-host-list">
            <div className="px-2 text-meta text-muted-foreground">{t('主机')}</div>
            {hosts.map((host) => (
              <Button
                key={host.id}
                variant="ghost"
                size="sm"
                className="w-full justify-start gap-2 font-normal"
                data-testid="account-host-row"
                data-host-id={host.id}
                data-host-active={host.active ? 'true' : 'false'}
                aria-current={host.active ? 'true' : undefined}
                disabled={!host.switchable || switchingHost}
                onClick={() => onSwitchHost?.(host.id)}
              >
                {host.local ? (
                  <Laptop className={MENU_ICON_CLS} />
                ) : (
                  <Monitor className={MENU_ICON_CLS} />
                )}
                <span className="truncate">{host.label}</span>
                {host.active && (
                  <Badge variant="outline" className="ml-auto flex-none font-normal">
                    {t('当前')}
                  </Badge>
                )}
              </Button>
            ))}
            {onRemoteHost && (
              <p className="px-2 text-meta text-muted-foreground" data-testid="account-host-hint">
                {t('远程工作区只能切回本机')}
              </p>
            )}
          </div>
          <Separator className="my-1.5" />
        </>
      )}
      <div className="flex flex-col gap-1">
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2 font-normal"
          data-testid="sidebar-account-settings"
          onClick={onAccountSettings}
        >
          <Settings className={MENU_ICON_CLS} />
          {t('账号设置')}
        </Button>
      </div>
    </>
  );
}

export function SidebarAccount() {
  const { t } = useI18n();
  const { user } = useLiveData();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [hostStatus, setHostStatus] = useState<DesktopHostStatus | null>(null);
  const [switchingHost, setSwitchingHost] = useState(false);

  const displayName = user.displayName.trim() !== '' ? user.displayName : BRAND.manifestName;
  const avatarSrc = user.avatarUrl;
  const hostBridge = desktopHost();
  const localConnection = hostStatus?.connections.find((conn) => conn.kind === 'local') ?? null;
  const onRemoteHost =
    hostStatus !== null && localConnection !== null && hostStatus.activeId !== localConnection.id;
  const hosts: AccountHostRow[] =
    hostStatus === null
      ? []
      : hostStatus.connections.map((conn) => ({
          id: conn.id,
          label: conn.kind === 'local' ? t('本机') : conn.name,
          active: conn.id === hostStatus.activeId,
          local: conn.kind === 'local',
          switchable:
            conn.id !== hostStatus.activeId && (onRemoteHost ? conn.kind === 'local' : true),
        }));

  useEffect(() => {
    if (!open || hostBridge === null) return;
    let cancelled = false;
    void hostBridge.status().then(
      (next) => {
        if (!cancelled) setHostStatus(next);
      },
      () => {
        if (!cancelled) setHostStatus(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hostBridge, open]);

  const navigateSettingsAccount = () => {
    setOpen(false);
    const scenario = searchParams.get('scenario');
    void navigate({
      pathname: '/app/settings/account',
      search: scenario ? `?scenario=${encodeURIComponent(scenario)}` : '',
    });
  };

  const handleSwitchHost = async (id: string) => {
    if (hostBridge === null) return;
    setSwitchingHost(true);
    try {
      const next = await hostBridge.switch(id);
      if (next !== null) setHostStatus(next);
      setOpen(false);
    } catch (error) {
      toastError(t('切换主机失败，请重试。'), error);
    } finally {
      setSwitchingHost(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid="sidebar-account"
            className="h-8 max-w-full min-w-0 justify-start gap-2 rounded-md px-2 font-normal text-foreground hover:bg-sidebar-hover"
          />
        }
      >
        <SeededAvatar
          className={ACCOUNT_AVATAR_CLS}
          name={displayName}
          src={avatarSrc}
          fallback="/avatar-user.png"
        />
        <span className="truncate text-ui">{displayName}</span>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        data-testid="sidebar-account-popover"
        className="w-64 p-2"
      >
        <SidebarAccountPanel
          displayName={displayName}
          avatarSrc={avatarSrc}
          onRemoteHost={onRemoteHost}
          desktopHostAvailable={hostBridge !== null}
          hosts={hosts}
          switchingHost={switchingHost}
          onAccountSettings={navigateSettingsAccount}
          onSwitchHost={(id) => void handleSwitchHost(id)}
        />
      </PopoverContent>
    </Popover>
  );
}
