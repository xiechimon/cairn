import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import {
  type CuaPermissionMode,
  connectHcMachine,
  type HcHarnessVersionInfo,
  type HcMachineInfo,
  type HcMachinePolicyEntry,
  type HcMachineWeight,
  hcBrowsersQueryKey,
  hcDesktopStatusQueryKey,
  hcHarnessVersionsQueryKey,
  hcMachinePoliciesQueryKey,
  hcMachinesQueryKey,
  setHcMachinePolicy,
  startHcBrowser,
  startHcDesktop,
  startHcProfileLogin,
  stopHcBrowser,
  stopHcDesktop,
  updateHcHarness,
  useHcBrowsers,
  useHcDesktopStatus,
  useHcHarnessVersions,
  useHcMachinePolicies,
  useHcMachines,
} from '../api/hc.js';
import { HcTerminalPane } from '../board/hc-terminal-pane.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { SettingsPanel } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';

const WEIGHT_ORDER: readonly HcMachineWeight[] = ['prefer', 'normal', 'less_often', 'manual_only'];

function weightLabel(t: TFunc, weight: HcMachineWeight): string {
  switch (weight) {
    case 'prefer':
      return t('优先');
    case 'normal':
      return t('正常');
    case 'less_often':
      return t('较少');
    case 'manual_only':
      return t('仅手动');
  }
}

function statusLabel(t: TFunc, state: string | undefined): string {
  if (state === 'connected' || state === 'online' || state === 'ready' || state === undefined) {
    return t('在线');
  }
  if (state === 'needs_login') return t('需要登录');
  return t('离线');
}

function isConnected(machine: HcMachineInfo): boolean {
  return (
    machine.state === undefined ||
    machine.state === 'connected' ||
    machine.state === 'online' ||
    machine.state === 'ready'
  );
}

function policyWeightOf(
  policies: HcMachinePolicyEntry[] | undefined,
  machine: string,
): HcMachineWeight {
  const lower = machine.toLowerCase();
  const hit = policies?.find((entry) => entry.machine.toLowerCase() === lower);
  return hit?.policy.weight ?? 'normal';
}

const PROFILE_IDS = ['default', 'work', 'personal'] as const;
type HcProfileId = (typeof PROFILE_IDS)[number];

function profileLabel(t: TFunc, profile: HcProfileId): string {
  switch (profile) {
    case 'default':
      return t('默认');
    case 'work':
      return t('工作');
    case 'personal':
      return t('个人');
  }
}

function HcHarnessRows({ teamId, machine }: { teamId: string; machine: string }) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const versionsQ = useHcHarnessVersions(teamId, machine, true, true);
  const harnesses = versionsQ.data ?? [];
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [profileId, setProfileId] = useState<HcProfileId>('default');
  const [login, setLogin] = useState<{
    machine: string;
    harness: string;
    terminalTarget: string;
  } | null>(null);

  const onUpdate = async (h: HcHarnessVersionInfo) => {
    if (!h.canAutoUpdate || pendingKey !== null) return;
    setPendingKey(h.harness);
    try {
      await updateHcHarness(teamId, { harness: h.harness, machine });
      toastSuccess(t('已请求更新'));
      await qc.invalidateQueries({ queryKey: hcHarnessVersionsQueryKey(teamId, machine) });
    } catch (error) {
      toastError(t('操作失败，请重试。'), error);
    } finally {
      setPendingKey(null);
    }
  };

  const onLogin = async (h: HcHarnessVersionInfo) => {
    if (pendingKey !== null) return;
    setPendingKey(`${h.harness}:login`);
    try {
      const res = await startHcProfileLogin(teamId, {
        harness: h.harness,
        profileId,
        machine,
      });
      const address = res.terminal?.address;
      if (address === undefined || address === '') {
        toastError(t('操作失败，请重试。'), new Error('hc login returned no terminal'));
      } else {
        const terminalTarget = !address.includes('/') ? `${machine}/${address}` : address;
        setLogin({ machine, harness: h.harness, terminalTarget });
      }
    } catch (error) {
      toastError(t('操作失败，请重试。'), error);
    } finally {
      setPendingKey(null);
    }
  };

  if (versionsQ.isLoading) {
    return <div className="px-4 py-2 text-meta text-content-secondary">{t('正在加载…')}</div>;
  }
  return (
    <>
      <div className="flex min-w-0 flex-col border-t border-border">
        {harnesses.map((h) => (
          <div
            key={h.harness}
            data-testid="hc-harness-row"
            data-harness={h.harness}
            className="flex min-h-11 items-center justify-between gap-3 px-4"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span translate="no" className="truncate text-body text-foreground">
                {h.harness}
              </span>
              <span className="truncate text-meta text-content-secondary">
                {h.installed ? (h.version ?? '') : t('未安装')}
              </span>
              {h.updateAvailable === true && h.latestVersion !== null && (
                <Badge variant="outline" data-testid="hc-harness-update-available">
                  {t('可更新到 {version}', { version: h.latestVersion ?? '' })}
                </Badge>
              )}
            </div>
            <div className="flex flex-none items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                data-testid="hc-harness-update"
                disabled={!h.canAutoUpdate || pendingKey !== null}
                title={h.canAutoUpdate ? undefined : h.manualHint}
                onClick={() => void onUpdate(h)}
              >
                {h.installed ? t('更新') : t('安装')}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="hc-profile-selector"
                      disabled={pendingKey !== null}
                    />
                  }
                >
                  {profileLabel(t, profileId)}
                </DropdownMenuTrigger>
                <KeyedMenuContent
                  side="bottom"
                  align="end"
                  sideOffset={4}
                  className="w-auto min-w-40"
                >
                  {PROFILE_IDS.map((option) => (
                    <KeyedMenuItem
                      key={option}
                      shortcut={option === 'personal' ? 'P' : option[0]?.toUpperCase()}
                      data-testid={`hc-profile-${option}`}
                      disabled={option === profileId}
                      onClick={() => setProfileId(option)}
                    >
                      {profileLabel(t, option)}
                    </KeyedMenuItem>
                  ))}
                </KeyedMenuContent>
              </DropdownMenu>
              <Button
                variant="ghost"
                size="sm"
                data-testid="hc-harness-login"
                disabled={pendingKey !== null}
                onClick={() => void onLogin(h)}
              >
                {t('登录')}
              </Button>
            </div>
          </div>
        ))}
      </div>
      <HcDesktopBrowserRows teamId={teamId} machine={machine} />
      {login !== null && (
        <DialogShell
          title={t('登录 {harness}', { harness: login.harness })}
          size="l"
          onClose={() => setLogin(null)}
        >
          <div
            data-testid="hc-profile-login-dialog"
            className="flex min-h-0 flex-1 flex-col"
            style={{ height: 420 }}
          >
            <HcTerminalPane
              teamId={teamId}
              binding={{
                teamId,
                taskId: '',
                terminalTarget: login.terminalTarget,
                machine: login.machine,
                harness: login.harness,
                oscStatus: null,
                humanIntervened: false,
                lastTailOutput: null,
                latestReport: null,
                updatedAt: Date.now(),
              }}
            />
          </div>
        </DialogShell>
      )}
    </>
  );
}

function HcDesktopBrowserRows({ teamId, machine }: { teamId: string; machine: string }) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const desktopQ = useHcDesktopStatus(teamId, machine, true);
  const browsersQ = useHcBrowsers(teamId, true);
  const [mode, setMode] = useState<CuaPermissionMode>('standard');
  const [busy, setBusy] = useState(false);
  const desktop = desktopQ.data ?? null;
  const installed = desktop?.installed === true;
  const running = desktop?.running === true;
  const activeSession = (browsersQ.data ?? []).find((b) => b.machine === machine);
  const desktopStatus = !installed ? t('未安装') : running ? t('运行中') : t('未启动');

  const onToggleDesktop = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (running) {
        await stopHcDesktop(teamId, { machine });
      } else {
        await startHcDesktop(teamId, { machine, permissionMode: mode });
      }
      await qc.invalidateQueries({ queryKey: hcDesktopStatusQueryKey(teamId, machine) });
    } catch (error) {
      toastError(t('操作失败，请重试。'), error);
    } finally {
      setBusy(false);
    }
  };

  const onToggleBrowser = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (activeSession !== undefined) {
        await stopHcBrowser(teamId, activeSession.id);
      } else {
        await startHcBrowser(teamId, { machine });
      }
      await qc.invalidateQueries({ queryKey: hcBrowsersQueryKey(teamId) });
    } catch (error) {
      toastError(t('操作失败，请重试。'), error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col border-t border-border">
      <div
        data-testid="hc-desktop-row"
        className="flex min-h-11 items-center justify-between gap-3 px-4"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-body text-foreground">{t('桌面控制')}</span>
          <span className="truncate text-meta text-content-secondary">{desktopStatus}</span>
        </div>
        <div className="flex flex-none items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="hc-desktop-mode-trigger"
                  disabled={busy || !installed}
                />
              }
            >
              {mode === 'standard' ? t('标准') : t('受限')}
            </DropdownMenuTrigger>
            <KeyedMenuContent side="bottom" align="end" sideOffset={4} className="w-auto min-w-40">
              <KeyedMenuItem
                shortcut="S"
                data-testid="hc-desktop-mode-standard"
                disabled={mode === 'standard'}
                onClick={() => setMode('standard')}
              >
                {t('标准')}
              </KeyedMenuItem>
              <KeyedMenuItem
                shortcut="B"
                data-testid="hc-desktop-mode-bounded"
                disabled={mode === 'bounded'}
                onClick={() => setMode('bounded')}
              >
                {t('受限')}
              </KeyedMenuItem>
            </KeyedMenuContent>
          </DropdownMenu>
          <Button
            variant="outline"
            size="sm"
            data-testid="hc-desktop-toggle"
            disabled={busy || !installed}
            onClick={() => void onToggleDesktop()}
          >
            {running ? t('停止') : t('启动')}
          </Button>
        </div>
      </div>
      <div
        data-testid="hc-browser-row"
        className="flex min-h-11 items-center justify-between gap-3 px-4"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-body text-foreground">{t('预览浏览器')}</span>
          <span className="truncate text-meta text-content-secondary">
            {activeSession !== undefined ? t('运行中') : t('未启动')}
          </span>
        </div>
        <Button
          variant="outline"
          size="sm"
          data-testid="hc-browser-toggle"
          disabled={busy}
          onClick={() => void onToggleBrowser()}
        >
          {activeSession !== undefined ? t('停止') : t('启动')}
        </Button>
      </div>
    </div>
  );
}

function HcMachineRow({
  teamId,
  machine,
  policies,
  expanded,
  onToggle,
}: {
  teamId: string;
  machine: HcMachineInfo;
  policies: HcMachinePolicyEntry[] | undefined;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const connected = isConnected(machine);
  const weight = policyWeightOf(policies, machine.name);
  const [busy, setBusy] = useState(false);

  const onReconnect = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await connectHcMachine(teamId, machine.name);
      await qc.invalidateQueries({ queryKey: hcMachinesQueryKey(teamId) });
    } catch (error) {
      toastError(t('重连失败，请重试。'), error);
    } finally {
      setBusy(false);
    }
  };

  const onPickWeight = async (next: HcMachineWeight) => {
    if (busy || next === weight) return;
    setBusy(true);
    try {
      await setHcMachinePolicy(teamId, machine.name, { weight: next });
      await qc.invalidateQueries({ queryKey: hcMachinePoliciesQueryKey(teamId) });
    } catch (error) {
      toastError(t('操作失败，请重试。'), error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="hc-machine-row" data-hc-machine={machine.name} className="min-w-0">
      <div className="flex min-h-11 items-center justify-between gap-3 px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span translate="no" className="truncate text-body text-foreground">
            {machine.name}
          </span>
          <Badge variant="outline">{statusLabel(t, machine.state)}</Badge>
        </div>
        <div className="flex flex-none items-center gap-2">
          {!connected && (
            <Button
              variant="outline"
              size="sm"
              data-testid="hc-machine-reconnect"
              disabled={busy}
              onClick={() => void onReconnect()}
            >
              {t('重连')}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="hc-machine-weight-trigger"
                  disabled={busy}
                />
              }
            >
              {weightLabel(t, weight)}
            </DropdownMenuTrigger>
            <KeyedMenuContent side="bottom" align="end" sideOffset={4} className="w-auto min-w-40">
              {WEIGHT_ORDER.map((option) => (
                <KeyedMenuItem
                  key={option}
                  shortcut={option === 'manual_only' ? 'M' : option[0]?.toUpperCase()}
                  data-testid={`hc-machine-weight-${option}`}
                  disabled={option === weight || busy}
                  onClick={() => void onPickWeight(option)}
                >
                  {weightLabel(t, option)}
                </KeyedMenuItem>
              ))}
            </KeyedMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="sm"
            data-testid="hc-machine-harnesses-toggle"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            {t('运行时')}
            <ChevronDown
              aria-hidden
              strokeWidth={1.75}
              className={expanded ? 'rotate-180' : undefined}
            />
          </Button>
        </div>
      </div>
      {expanded && <HcHarnessRows teamId={teamId} machine={machine.name} />}
    </div>
  );
}

export function HcMachinesPanel({ teamId, live }: { teamId?: string; live: boolean }) {
  const { t } = useI18n();
  const machinesQ = useHcMachines(teamId, live);
  const policiesQ = useHcMachinePolicies(teamId, live);
  const [expandedMachines, setExpandedMachines] = useState<Record<string, boolean>>({});
  const machines = machinesQ.data ?? [];

  if (!live || teamId === undefined || machines.length === 0) return null;

  return (
    <SettingsPanel
      header={
        <div className="flex w-full items-center justify-between gap-3">
          <h2 className="m-0 text-heading font-title text-foreground">{t('远端终端节点')}</h2>
        </div>
      }
    >
      <div data-testid="hc-machines-panel" className="flex min-w-0 flex-col">
        {machines.map((machine) => (
          <HcMachineRow
            key={machine.name}
            teamId={teamId}
            machine={machine}
            policies={policiesQ.data}
            expanded={expandedMachines[machine.name] === true}
            onToggle={() =>
              setExpandedMachines((prev) => ({
                ...prev,
                [machine.name]: prev[machine.name] !== true,
              }))
            }
          />
        ))}
      </div>
    </SettingsPanel>
  );
}
