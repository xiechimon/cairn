import { AGENT_BROWSER_IDLE_HANDBACK_MS, type ComputerRecord } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { Globe } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  acquireComputerControl,
  releaseComputerControl,
  renewComputerControl,
} from '../api/computer-screen.js';
import { useComputers } from '../api/hooks.js';
import { refreshQueries } from '../api/invalidate.js';
import { useLiveData } from '../api/provider.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SidePanel, SidePanelHead, SidePanelTitle } from '../components/side-panel.js';
import { Button } from '../components/ui/button.js';
import { isDesktopShell } from '../desktop-shell.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import {
  type BrowserLiveStatus,
  BrowserLiveView,
  releaseBrowserStream,
} from './browser-live-view.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from './file-pane.js';
import { THREAD_PARAM, VIEW_PARAM } from './thread-copy.js';
import { useMediaQuery, useNarrow } from './use-narrow.js';

const RENEW_MS = 15_000;
const IDLE_CHECK_MS = 5_000;
const COMPUTERS_REFRESH_MS = 3_000;
const TAKE_OVER_QUERY = '(min-width: 768px)';
const BROWSER_PANE = 'browser';
const TAKE_OVER_STATE = 'browserTakeOver';

const SEEN_KEY = 'cairn.browser-entry-seen';

const heldLeases = new Map<string, { leaseId: string; expiresAt: number }>();
const leaseListeners = new Set<() => void>();

function notifyLeaseListeners(): void {
  for (const listener of leaseListeners) listener();
}

export function registerBrowserLease(
  computerId: string,
  lease: { leaseId: string; expiresAt: number },
): void {
  heldLeases.set(computerId, lease);
  notifyLeaseListeners();
}

export function getHeldLease(computerId: string | null): string | null {
  if (computerId === null) return null;
  const entry = heldLeases.get(computerId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    heldLeases.delete(computerId);
    return null;
  }
  return entry.leaseId;
}

export function releaseBrowserPaneResources(
  teamId?: string,
  computerId?: string | null,
  onReleaseLease?: (teamId: string, computerId: string, leaseId: string) => void,
): void {
  releaseBrowserStream(computerId ?? undefined);
  const targets =
    computerId !== undefined && computerId !== null
      ? (() => {
          const entry = heldLeases.get(computerId);
          return entry ? [[computerId, entry] as const] : [];
        })()
      : [...heldLeases.entries()];
  let changed = false;
  for (const [id, entry] of targets) {
    heldLeases.delete(id);
    changed = true;
    if (teamId !== undefined) {
      if (onReleaseLease !== undefined) onReleaseLease(teamId, id, entry.leaseId);
      else void releaseComputerControl(teamId, id, entry.leaseId).catch(() => undefined);
    }
  }
  if (changed) notifyLeaseListeners();
}

export function useBrowserDot(
  stream: readonly ChiefStreamItem[],
  browser: ComputerRecord | null,
  open: boolean,
): 'none' | 'new' | 'needs-you' {
  const latest = stream.findLast((item) => item.kind === 'browser-entry');
  const latestKey = latest?.kind === 'browser-entry' ? `${latest.id}:${latest.url}` : null;
  const [seen, setSeen] = useState(() => safeLocalStorage()?.getItem(SEEN_KEY) ?? null);
  useEffect(() => {
    if (!open || latestKey === null || latestKey === seen) return;
    safeSetItem(SEEN_KEY, latestKey);
    setSeen(latestKey);
  }, [open, latestKey, seen]);
  if (browser === null) return 'none';
  if (browser.handoffReason !== null && browser.controlHolder !== 'user') return 'needs-you';
  return !open && latestKey !== null && latestKey !== seen ? 'new' : 'none';
}

export function useAgentBrowser(): ComputerRecord | null {
  const { live, teamId } = useLiveData();
  const computersQ = useComputers(teamId, live, COMPUTERS_REFRESH_MS);
  return computersQ.data?.find((computer) => computer.kind === 'browser') ?? null;
}

export function useCanTakeOverBrowser(): boolean {
  const wide = useMediaQuery(TAKE_OVER_QUERY);
  return wide || isDesktopShell();
}

export function useOpenBrowserPane(): (takeOver: boolean) => void {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (takeOver) => {
    const params = new URLSearchParams(search);
    for (const key of [THREAD_PARAM, VIEW_PARAM, ARTIFACT_PARAM, ARTIFACT_NAME_PARAM, 'tab'])
      params.delete(key);
    params.set('pane', BROWSER_PANE);
    navigate(
      { pathname, search: `?${params.toString()}` },
      { replace: true, state: takeOver ? { [TAKE_OVER_STATE]: true } : null },
    );
  };
}

function takeOverRequested(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>)[TAKE_OVER_STATE] === true
  );
}

export function useBrowserControl(teamId: string | undefined, computer: ComputerRecord | null) {
  const qc = useQueryClient();
  const computerId = computer?.id ?? null;
  const [leaseId, setLeaseIdState] = useState<string | null>(() => getHeldLease(computerId));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [handedBack, setHandedBack] = useState(false);
  const lastInput = useRef(Date.now());

  const setLeaseId = (next: { leaseId: string; expiresAt: number } | null) => {
    if (computerId !== null) {
      if (next === null) heldLeases.delete(computerId);
      else heldLeases.set(computerId, next);
      notifyLeaseListeners();
    }
    setLeaseIdState(next?.leaseId ?? null);
  };

  useEffect(() => {
    const sync = () => setLeaseIdState(getHeldLease(computerId));
    sync();
    leaseListeners.add(sync);
    return () => {
      leaseListeners.delete(sync);
    };
  }, [computerId]);

  const holder = computer?.controlHolder ?? null;
  const previousHolder = useRef(holder);
  useEffect(() => {
    const was = previousHolder.current;
    previousHolder.current = holder;
    if (computerId === null || was !== 'user' || holder === 'user') return;
    heldLeases.delete(computerId);
    setLeaseIdState(null);
  }, [computerId, holder]);

  const refresh = () => refreshQueries(qc, { queryKey: ['computers', teamId] });

  const giveBack = () => {
    if (teamId === undefined || computerId === null || leaseId === null || busy) return;
    setBusy(true);
    void releaseComputerControl(teamId, computerId, leaseId)
      .catch(() => undefined)
      .then(() => {
        setLeaseId(null);
        setHandedBack(true);
        return refresh();
      })
      .finally(() => setBusy(false));
  };

  const take = () => {
    if (teamId === undefined || computerId === null || leaseId !== null || busy) return;
    setBusy(true);
    setFailed(false);
    setHandedBack(false);
    void acquireComputerControl(teamId, computerId)
      .then((lease) => {
        lastInput.current = Date.now();
        setLeaseId({ leaseId: lease.leaseId, expiresAt: lease.expiresAt });
        return refresh();
      })
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    if (teamId === undefined || computerId === null || leaseId === null) return;
    const ping = () => {
      void renewComputerControl(teamId, computerId, leaseId)
        .then((lease) => {
          heldLeases.set(computerId, { leaseId: lease.leaseId, expiresAt: lease.expiresAt });
        })
        .catch(() => {
          heldLeases.delete(computerId);
          setLeaseIdState(null);
        });
    };
    ping();
    const renew = window.setInterval(ping, RENEW_MS);
    return () => window.clearInterval(renew);
  }, [teamId, computerId, leaseId]);

  const latestGiveBack = useRef(giveBack);
  latestGiveBack.current = giveBack;
  useEffect(() => {
    if (leaseId === null) return;
    const idle = window.setInterval(() => {
      if (Date.now() - lastInput.current >= AGENT_BROWSER_IDLE_HANDBACK_MS)
        latestGiveBack.current();
    }, IDLE_CHECK_MS);
    return () => window.clearInterval(idle);
  }, [leaseId]);

  return {
    leaseId,
    busy,
    failed,
    handedBack,
    take,
    giveBack,
    touched: () => {
      lastInput.current = Date.now();
    },
  };
}

function hostOf(url: string | null): string | null {
  if (url === null || !URL.canParse(url)) return url;
  const parsed = new URL(url);
  return parsed.protocol === 'about:'
    ? null
    : `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
}

export function BrowserPane({
  onClose,
  onShowChat,
  hosted = false,
}: {
  onClose: () => void;
  onShowChat: () => void;
  hosted?: boolean;
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const location = useLocation();
  const navigate = useNavigate();
  const narrow = useNarrow();
  const computer = useAgentBrowser();
  const control = useBrowserControl(teamId, computer);
  const canTakeOver = useCanTakeOverBrowser();
  const [url, setUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<BrowserLiveStatus>('connecting');
  const wantsTakeOver = takeOverRequested(location.state);

  useEffect(() => {
    if (!wantsTakeOver || computer === null) return;
    navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: null },
    );
    if (canTakeOver) control.take();
  });

  const online = computer?.machine.online === true && computer.state !== 'failed';
  const held = control.leaseId !== null;
  const waiting = computer?.handoffReason != null && !held;
  const closed = status === 'closed' || status === 'outdated';
  const statusLine = !online
    ? t('电脑离线')
    : control.failed
      ? t('未能接管，电脑没有响应')
      : held
        ? t('你在操作，Coordinator 先等着')
        : waiting
          ? t('需要你登录')
          : status === 'closed'
            ? t('浏览器已关闭')
            : control.handedBack
              ? t('你已交还 · Coordinator 已继续')
              : t('只看画面，Coordinator 照常工作');
  const host = hostOf(url);

  const title = t('Coordinator 的浏览器');
  const body =
    computer === null ? (
      <p data-testid="browser-pane-empty" className="m-0 px-4 pt-8 text-ui text-content-tertiary">
        {t('Coordinator 尚未打开浏览器')}
      </p>
    ) : (
      <>
        <div className="flex h-8 flex-none items-center gap-2 px-4">
          <span
            data-testid="browser-pane-url"
            title={url ?? undefined}
            className="min-w-0 truncate rounded-(--radius-compact) bg-muted px-2 py-0.5 text-meta text-content-secondary"
          >
            {host === null ? t('空白页') : truncateMiddle(host, 60)}
          </span>
          {hosted && (
            <span className="ml-auto truncate text-meta text-content-tertiary">
              {computer.machine.name}
            </span>
          )}
        </div>
        {teamId !== undefined && (
          <BrowserLiveView
            key={computer.id}
            teamId={teamId}
            computer={computer}
            leaseId={online ? control.leaseId : null}
            onStatus={setStatus}
            onUrl={setUrl}
            onInput={control.touched}
          />
        )}
        <div
          data-testid="browser-pane-strip"
          data-held={held ? 'true' : 'false'}
          className="flex min-h-12 flex-none flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        >
          {waiting && online && (
            <span
              aria-hidden="true"
              data-slot="needs-you-dot"
              className="size-1.5 flex-none rounded-full bg-(--card-button)"
            />
          )}
          <span
            data-testid="browser-pane-status"
            className="min-w-0 flex-1 truncate text-meta text-content-secondary"
          >
            {statusLine}
          </span>
          {!canTakeOver && online && !held && !closed && (
            <span className="text-meta text-content-tertiary">
              {t('在桌面端或更宽的窗口里接管')}
            </span>
          )}
          {(held || !closed || !online) && (
            <Button
              type="button"
              size="sm"
              variant={held || waiting ? 'default' : 'outline'}
              data-testid="browser-pane-control"
              data-held={held ? 'true' : 'false'}
              disabled={!online || control.busy || (!held && !canTakeOver)}
              className="flex-none px-3 pointer-coarse:h-11 pointer-coarse:px-4"
              onClick={held ? control.giveBack : control.take}
            >
              {held ? t('交还') : t('接管')}
            </Button>
          )}
        </div>
      </>
    );

  if (hosted) return body;

  return (
    <SidePanel label={title} onDismiss={onClose} testId="browser-pane">
      <SidePanelHead closeLabel={t('关闭')} onClose={onClose}>
        {narrow ? (
          <div className="flex min-w-0 flex-1">
            <SegmentedTabs
              value="browser"
              label={t('对话或浏览器')}
              onChange={(next) => {
                if (next === 'chat') onShowChat();
              }}
              options={[
                { value: 'chat', label: t('对话'), testId: 'browser-focus-chat' },
                { value: 'browser', label: t('浏览器'), testId: 'browser-focus-browser' },
              ]}
            />
          </div>
        ) : (
          <SidePanelTitle>
            <span className="truncate">{title}</span>
            {computer !== null && (
              <span className="truncate text-ui font-normal text-content-tertiary">
                {computer.machine.name}
              </span>
            )}
          </SidePanelTitle>
        )}
      </SidePanelHead>
      {body}
    </SidePanel>
  );
}

export function BrowserGlobeButton({
  open,
  onToggle,
  round = false,
  dot,
}: {
  open: boolean;
  onToggle: () => void;
  round?: boolean;
  dot: 'none' | 'new' | 'needs-you';
}) {
  const { t } = useI18n();
  const label = dot === 'needs-you' ? t('浏览器，需要你登录') : t('Coordinator 的浏览器');
  return (
    <IconTooltip
      label={label}
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon"
          aria-pressed={open}
          data-testid="browser-toggle"
          data-dot={dot}
          onClick={onToggle}
          className={cn(
            'relative text-content-tertiary hover:text-foreground aria-pressed:bg-(--hover-1) aria-pressed:text-foreground',
            round &&
              'size-11.5 rounded-full bg-popover text-foreground shadow-(--e2) hover:bg-popover dark:hover:bg-popover aria-pressed:bg-(--hover-1) dark:aria-pressed:bg-(--hover-1)',
          )}
        />
      }
    >
      <Globe aria-hidden="true" className={round ? 'size-5.5' : undefined} />
      {dot !== 'none' && (
        <span
          aria-hidden="true"
          data-slot={dot === 'needs-you' ? 'needs-you-dot' : 'browser-new-dot'}
          className={cn(
            'absolute size-1.75 rounded-full',
            round ? 'top-2.5 right-2.5' : 'top-1 right-1',
            dot === 'needs-you' ? 'bg-(--card-button)' : 'bg-running',
          )}
        />
      )}
    </IconTooltip>
  );
}
