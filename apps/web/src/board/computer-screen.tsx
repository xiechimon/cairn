import { type ComputerRecord, parseScreenRefusal, type ScreenRefusalKind } from '@cairn/shared';
import { MonitorSmartphone } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client.js';
import { computerScreenWsUrl, openComputerScreen } from '../api/computer-screen.js';
import { Button } from '../components/ui/button.js';
import { ownComputerBridge } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';

type ScreenStatus = 'connecting' | 'connected' | 'placeholder' | 'failed';
type NovncRfb = import('@novnc/novnc').default;

const lastFrames = new Map<string, string>();

function rememberFrame(computerId: string, host: HTMLElement) {
  const canvas = host.querySelector('canvas');
  if (canvas === null || canvas.width === 0 || canvas.height === 0) return;
  try {
    lastFrames.set(computerId, canvas.toDataURL('image/jpeg', 0.8));
  } catch {
    lastFrames.delete(computerId);
  }
}

function utf8FromLatin1(text: string): string {
  return new TextDecoder().decode(Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff));
}

function resyncScale(rfb: NovncRfb) {
  rfb.scaleViewport = false;
  rfb.scaleViewport = true;
}

function useOpenLocalSystemSettings(machineId: string, wanted: boolean): (() => void) | null {
  const [open, setOpen] = useState<(() => void) | null>(null);
  useEffect(() => {
    const bridge = wanted ? ownComputerBridge() : undefined;
    if (bridge?.machineId === undefined) return;
    let live = true;
    void bridge.machineId().then(
      (id) => {
        if (live && id === machineId) setOpen(() => () => void bridge.guide());
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [machineId, wanted]);
  return open;
}

function refusalLine(kind: ScreenRefusalKind, reason: string, local: boolean, t: TFunc): string {
  switch (kind) {
    case 'no-permission':
      return local
        ? t('Cairn 未获准录制这台电脑的屏幕')
        : t('Cairn 未获准录制这台电脑的屏幕，请在它的系统设置里允许');
    case 'locked':
      return t('这台电脑已锁屏或在休眠');
    case 'no-display':
      return t('这台电脑没有显示器');
    case 'other':
      return reason;
  }
}

export function MachineScreenSurface({
  teamId,
  computer,
  leaseId,
  interactive,
  awaitControl = false,
}: {
  teamId: string;
  computer: ComputerRecord;
  leaseId: string | null;
  interactive: boolean;
  awaitControl?: boolean;
}) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<NovncRfb | null>(null);
  const [status, setStatus] = useState<ScreenStatus>('connecting');
  const [refusal, setRefusal] = useState<{ kind: ScreenRefusalKind; reason: string } | null>(null);
  const [lastFrame, setLastFrame] = useState(() => lastFrames.get(computer.id) ?? null);
  const online = computer.machine.online && computer.state !== 'failed';
  const controlLease = interactive ? leaseId : null;
  const openSystemSettings = useOpenLocalSystemSettings(
    computer.machine.id,
    status === 'failed' && refusal?.kind === 'no-permission',
  );

  useEffect(() => {
    if (!online || host.current === null) {
      setStatus('placeholder');
      return;
    }
    const target = host.current;
    let cancelled = false;
    let rfb: NovncRfb | null = null;
    setStatus('connecting');
    setRefusal(null);
    if (awaitControl && controlLease === null) return;
    const connect = async () => {
      try {
        const opened = await openComputerScreen(
          teamId,
          computer.id,
          controlLease !== null ? { kind: 'control', leaseId: controlLease } : { kind: 'view' },
        );
        if (cancelled) return;
        const { default: RFB } = await import('@novnc/novnc');
        if (cancelled) return;
        rfb = new RFB(target, computerScreenWsUrl(opened.path), {
          wsProtocols: opened.wsProtocols,
        });
        rfb.viewOnly = !interactive;
        rfb.clipViewport = false;
        rfb.scaleViewport = true;
        rfb.focusOnClick = interactive;
        rfb.showDotCursor = interactive;
        rfb.background = 'transparent';
        rfbRef.current = rfb;
        rfb.addEventListener('connect', () => {
          if (cancelled || rfb == null) return;
          setStatus('connected');
          resyncScale(rfb);
          requestAnimationFrame(() => {
            if (cancelled || rfbRef.current == null) return;
            resyncScale(rfbRef.current);
            if (interactive) rfbRef.current.focus({ preventScroll: true });
          });
        });
        rfb.addEventListener('disconnect', () => {
          if (cancelled) return;
          rememberFrame(computer.id, target);
          setLastFrame(lastFrames.get(computer.id) ?? null);
          setStatus((current) => (current === 'failed' ? current : 'placeholder'));
        });
        rfb.addEventListener('securityfailure', (event) => {
          if (cancelled) return;
          const reason = (event as CustomEvent<{ reason?: string }>).detail.reason;
          setRefusal(
            reason !== undefined && reason !== ''
              ? parseScreenRefusal(utf8FromLatin1(reason))
              : null,
          );
          setStatus('failed');
        });
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
          setStatus('placeholder');
          return;
        }
        setStatus('failed');
      }
    };
    void connect();
    return () => {
      cancelled = true;
      rfbRef.current = null;
      rememberFrame(computer.id, target);
      setLastFrame(lastFrames.get(computer.id) ?? null);
      rfb?.disconnect();
      target.replaceChildren();
    };
  }, [
    teamId,
    computer.id,
    computer.machine.online,
    interactive,
    controlLease,
    online,
    awaitControl,
  ]);

  useEffect(() => {
    const rfb = rfbRef.current;
    if (rfb == null || status !== 'connected') return;
    rfb.viewOnly = !interactive;
    rfb.focusOnClick = interactive;
    rfb.showDotCursor = interactive;
    if (interactive) rfb.focus({ preventScroll: true });
  }, [interactive, status]);

  if (!online)
    return (
      <div
        data-testid="machine-screen"
        data-status="offline"
        className="grid h-full w-full place-items-center px-6 text-center text-meta text-content-tertiary"
      >
        {t('电脑离线')}
      </div>
    );

  return (
    <div
      data-testid="machine-screen"
      data-status={status}
      data-interactive={interactive ? 'true' : 'false'}
      className={`relative h-full w-full overflow-hidden ${interactive ? 'cursor-none touch-none' : 'cursor-default'}`}
    >
      {status !== 'connected' && lastFrame !== null && (
        <img
          alt=""
          aria-hidden="true"
          data-testid="machine-screen-last-frame"
          src={lastFrame}
          className={`absolute inset-0 h-full w-full object-contain ${status === 'connecting' ? '' : 'opacity-35'}`}
        />
      )}
      <div ref={host} className="h-full w-full overflow-hidden [&_canvas]:outline-none" />
      {status !== 'connected' && (status !== 'connecting' || lastFrame === null) && (
        <div
          data-testid="machine-screen-notice"
          data-kind={status === 'failed' ? (refusal?.kind ?? 'other') : status}
          className="absolute inset-0 grid place-items-center px-6 text-center text-meta text-(--lightbox-ink)"
        >
          <span className="flex max-w-96 flex-col items-center gap-3">
            <MonitorSmartphone aria-hidden="true" className="size-5.5 opacity-60" />
            <span>
              {status === 'connecting'
                ? t('正在连接屏幕')
                : status === 'failed'
                  ? refusal === null
                    ? t('暂时无法连接屏幕')
                    : refusalLine(refusal.kind, refusal.reason, openSystemSettings !== null, t)
                  : t('这台电脑现在没有画面')}
            </span>
            {status === 'failed' && openSystemSettings !== null && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="machine-screen-open-settings"
                className="pointer-coarse:h-11"
                onClick={openSystemSettings}
              >
                {t('打开系统设置')}
              </Button>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
