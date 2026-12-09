import type { OarTerminalAdapterLoader } from './inspector-shell-panel.js';

let initPromise: Promise<void> | undefined;

function token(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value === '' ? undefined : value;
}

/**
 * A ghostty-web terminal renderer for one machine surface. The WASM parser is
 * initialised once per page; every machine gets its own Terminal instance and
 * disposes it when its tab unmounts. There is no PTY relay in this version, so
 * the caller supplies a translated banner stating that plainly — keys are
 * captured locally, never sent, and never echoed as if a shell were attached.
 */
export function createMachineShellAdapter(banner: string): OarTerminalAdapterLoader {
  return async () => {
    const { init, Terminal } = await import('ghostty-web');
    if (initPromise === undefined) {
      initPromise = init().catch((error: unknown) => {
        initPromise = undefined;
        throw error;
      });
    }
    await initPromise;

    let terminal: InstanceType<typeof Terminal> | undefined;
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
          ...(fontFamily === undefined ? {} : { fontFamily }),
          ...(theme === undefined ? {} : { theme }),
        });
        terminal.open(container);
        terminal.write(`${banner}\r\n`);
      },
      dispose() {
        terminal?.dispose();
        terminal = undefined;
      },
    };
  };
}
