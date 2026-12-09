import '@xterm/xterm/css/xterm.css';
import type { OarTerminalAdapterLoader } from './inspector-shell-panel.js';

function token(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value === '' ? undefined : value;
}

/**
 * An `@xterm/xterm` terminal renderer for one machine surface. Every machine
 * gets its own Terminal + FitAddon instance and disposes it when its drawer
 * collapses or its tab unmounts. There is no PTY relay in this version, so
 * the caller supplies a translated banner stating that plainly — keys are
 * captured locally, never sent, and never echoed as if a shell were attached.
 */
export function createMachineShellAdapter(banner: string): OarTerminalAdapterLoader {
  return async () => {
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
    ]);

    let terminal: InstanceType<typeof Terminal> | undefined;
    let fitAddon: InstanceType<typeof FitAddon> | undefined;
    let resizeObserver: ResizeObserver | undefined;

    return {
      mount(container) {
        const foreground = token('--foreground');
        const background = token('--card');
        const cursor = token('--accent');
        const theme =
          foreground !== undefined && background !== undefined
            ? { foreground, background, ...(cursor === undefined ? {} : { cursor }) }
            : undefined;
        const fontFamily = token('--font-mono');
        terminal = new Terminal({
          cols: 80,
          rows: 12,
          fontSize: 13,
          convertEol: true,
          ...(fontFamily === undefined ? {} : { fontFamily }),
          ...(theme === undefined ? {} : { theme }),
        });
        fitAddon = new FitAddon();
        terminal.loadAddon(fitAddon);
        terminal.open(container);
        fitAddon.fit();
        terminal.writeln(banner);

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            fitAddon?.fit();
          });
          resizeObserver.observe(container);
        }
      },
      dispose() {
        resizeObserver?.disconnect();
        resizeObserver = undefined;
        fitAddon?.dispose();
        fitAddon = undefined;
        terminal?.dispose();
        terminal = undefined;
      },
    };
  };
}
