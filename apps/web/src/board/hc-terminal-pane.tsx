import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef, useState } from 'react';
import { type HcTaskBinding, hcTerminalWsUrl, mintHcTerminalTicket } from '../api/hc.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';

type ConnectionPhase = 'connecting' | 'connected' | 'exited' | 'error';

function readXtermTheme() {
  const styles = getComputedStyle(document.documentElement);
  const bg = styles.getPropertyValue('--background').trim();
  const fg = styles.getPropertyValue('--foreground').trim();
  const cursor = styles.getPropertyValue('--accent').trim();
  const selection = styles.getPropertyValue('--tint-working').trim();
  return {
    ...(bg ? { background: bg } : {}),
    ...(fg ? { foreground: fg } : {}),
    ...(cursor ? { cursor } : {}),
    ...(selection ? { selectionBackground: selection } : {}),
  };
}

export function HcTerminalPane({ teamId, binding }: { teamId: string; binding: HcTaskBinding }) {
  const { t } = useI18n();
  const hostRef = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<ConnectionPhase>('connecting');
  const [statusError, setStatusError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let disposed = false;
    let ws: WebSocket | null = null;
    const styles = getComputedStyle(document.documentElement);
    const mono = styles.getPropertyValue('--font-mono').trim();
    const term = new Terminal({
      cursorBlink: true,
      convertEol: false,
      ...(mono ? { fontFamily: mono } : {}),
      theme: readXtermTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);

    const safeFit = () => {
      if (container.clientWidth > 0 && container.clientHeight > 0) {
        fit.fit();
      }
    };
    safeFit();

    const themeObserver = new MutationObserver(() => {
      term.options.theme = readXtermTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });

    const resizeObserver = new ResizeObserver(() => {
      safeFit();
      if (ws && ws.readyState === WebSocket.OPEN && term.cols > 0 && term.rows > 0) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    });
    resizeObserver.observe(container);

    const dataDispose = term.onData((data) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    setPhase('connecting');
    setStatusError(null);

    const cols = Math.max(20, term.cols || 80);
    const rows = Math.max(5, term.rows || 24);

    void mintHcTerminalTicket(teamId, binding.terminalTarget, cols, rows)
      .then((minted) => {
        if (disposed) return;
        const socket = new WebSocket(
          hcTerminalWsUrl(teamId, binding.terminalTarget, minted.ticket),
        );
        ws = socket;
        socket.addEventListener('open', () => {
          if (disposed) {
            socket.close();
            return;
          }
          setPhase('connected');
          safeFit();
          if (term.cols > 0 && term.rows > 0) {
            socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
          }
        });
        socket.addEventListener('message', (event) => {
          try {
            const msg = JSON.parse(String(event.data)) as {
              type?: unknown;
              data?: unknown;
              message?: unknown;
              reason?: unknown;
            };
            if (msg.type === 'output' && typeof msg.data === 'string') {
              term.write(msg.data);
            } else if (msg.type === 'exit') {
              setPhase('exited');
            } else if (msg.type === 'error') {
              setPhase('error');
              setStatusError(typeof msg.message === 'string' ? msg.message : t('连接出错'));
            }
          } catch (err) {
            setPhase('error');
            setStatusError(err instanceof Error ? err.message : t('连接出错'));
          }
        });
        socket.addEventListener('close', () => {
          if (disposed) return;
          setPhase((current) => (current === 'error' ? current : 'exited'));
        });
        socket.addEventListener('error', () => {
          if (disposed) return;
          setPhase('error');
          setStatusError(t('连接出错'));
        });
      })
      .catch((err) => {
        if (disposed) return;
        setPhase('error');
        setStatusError(err instanceof Error ? err.message : t('连接出错'));
      });

    return () => {
      disposed = true;
      dataDispose.dispose();
      resizeObserver.disconnect();
      themeObserver.disconnect();
      if (ws) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
        ws = null;
      }
      term.dispose();
    };
  }, [teamId, binding.terminalTarget, attempt, t]);

  const oscLabel =
    binding.oscStatus?.state === 'blocked'
      ? t('等待确认')
      : binding.oscStatus?.state === 'working'
        ? t('运行中')
        : null;

  const phaseLabel =
    phase === 'connected'
      ? t('已连接')
      : phase === 'connecting'
        ? t('连接终端…')
        : phase === 'error'
          ? (statusError ?? t('连接出错'))
          : t('终端已退出');

  return (
    <div data-testid="hc-terminal-pane" className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex flex-none items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-caption text-content-secondary">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono">{binding.terminalTarget}</span>
          {binding.harness && <span className="truncate">{binding.harness}</span>}
          {oscLabel && <span data-testid="hc-terminal-osc-state">{oscLabel}</span>}
        </div>
        <div className="flex flex-none items-center gap-2">
          <span data-testid="hc-terminal-connection">{phaseLabel}</span>
          {(phase === 'exited' || phase === 'error') && (
            <Button
              variant="ghost"
              size="xs"
              data-testid="hc-terminal-reconnect"
              onClick={() => setAttempt((n) => n + 1)}
            >
              {t('重新连接')}
            </Button>
          )}
        </div>
      </div>
      <div
        ref={hostRef}
        translate="no"
        className="min-h-0 flex-1 overflow-hidden p-2 text-code font-mono"
      />
    </div>
  );
}
