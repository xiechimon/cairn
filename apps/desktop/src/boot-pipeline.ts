import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ShellEnvironmentPatch } from '@cairn/shared/shell-env';

export const REVEAL_FALLBACK_MS = 1_500;
export const SHELL_ENV_CACHE_FILE = 'shell-env.json';

export interface BootShellHandle {
  /** Reveal the window shell (called once ready or when the reveal fallback timer fires). */
  reveal: () => void;
  /** Window backgroundColor token used for T0 first paint. */
  backgroundColor?: string;
}

export interface ParallelDesktopBootDeps<TEnv, TServer> {
  /** T0: Prepare the cached window shell with backgroundColor before server readiness. */
  prepareWindowShell: () => BootShellHandle | Promise<BootShellHandle>;
  /** Reveal fallback timeout in ms (defaults to REVEAL_FALLBACK_MS). */
  revealFallbackMs?: number;
  /** T1a: Seed cached shell-env.json synchronously/fast before starting the embedded server. */
  seedCachedShellEnv: () => TEnv | Promise<TEnv>;
  /** T1b: Start the embedded server / resolve boot connection using the seeded env. */
  startEmbeddedServer: (seededEnv: TEnv) => Promise<TServer>;
  /** T1c: Non-interactive `-lc` background shell env refresh (runs detached / non-blocking). */
  refreshShellEnvInBackground: () => Promise<void>;
  /** Paint/navigate the ready window once T0 + T1a/T1b complete. */
  paintReadyWindow: (shell: BootShellHandle, server: TServer) => void | Promise<void>;
  /** T2: Post-paint probes (remote hosts, OAuth tokens, update checks) run via Promise.allSettled. */
  postPaintProbes?: ReadonlyArray<() => Promise<unknown>>;
  /** Optional error logger for background shell-env refresh. */
  onBackgroundError?: (error: unknown) => void;
}

export interface ParallelDesktopBootResult<TEnv, TServer> {
  shell: BootShellHandle;
  seededEnv: TEnv;
  server: TServer;
  revealFallbackFired: boolean;
  /** Resolves when T2 post-paint probes settle (never awaited before first paint). */
  postPaintSettled: Promise<PromiseSettledResult<unknown>[]>;
}

/** Reads a cached shell-env.json patch, returning an empty patch on missing or invalid JSON. */
export function readCachedShellEnv(cachePath: string): ShellEnvironmentPatch {
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const patch: ShellEnvironmentPatch = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string' && value.length > 0) {
        (patch as Record<string, string>)[key] = value;
      }
    }
    return patch;
  } catch {
    return {};
  }
}

/** Persists a shell-env.json patch for fast T1 seeding on subsequent boots. */
export function writeCachedShellEnv(cachePath: string, patch: ShellEnvironmentPatch): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${JSON.stringify(patch, null, 2)}\n`, { mode: 0o600 });
}

/**
 * 3-stage parallel desktop boot pipeline:
 * - T0: cached window shell with `backgroundColor` + `revealFallbackTimer`
 * - T1: cached `shell-env.json` seed + embedded server startup + non-interactive `-lc` background refresh
 * - T2: post-paint `Promise.allSettled` remote/OAuth probes (never blocking first paint)
 */
export async function runParallelDesktopBoot<TEnv, TServer>(
  deps: ParallelDesktopBootDeps<TEnv, TServer>,
): Promise<ParallelDesktopBootResult<TEnv, TServer>> {
  const revealFallbackMs = deps.revealFallbackMs ?? REVEAL_FALLBACK_MS;
  let revealFallbackFired = false;
  let revealFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const t0WindowShell = async (): Promise<BootShellHandle> => {
    const shell = await deps.prepareWindowShell();
    revealFallbackTimer = setTimeout(() => {
      revealFallbackFired = true;
      shell.reveal();
    }, revealFallbackMs);
    revealFallbackTimer.unref?.();
    return shell;
  };

  const t1ServerBoot = async (): Promise<{ seededEnv: TEnv; server: TServer }> => {
    const seededEnv = await deps.seedCachedShellEnv();
    void Promise.resolve()
      .then(() => deps.refreshShellEnvInBackground())
      .catch((error: unknown) => {
        deps.onBackgroundError?.(error);
      });
    const server = await deps.startEmbeddedServer(seededEnv);
    return { seededEnv, server };
  };

  const [shell, { seededEnv, server }] = await Promise.all([t0WindowShell(), t1ServerBoot()]);

  if (revealFallbackTimer !== null) {
    clearTimeout(revealFallbackTimer);
    revealFallbackTimer = null;
  }

  await deps.paintReadyWindow(shell, server);
  shell.reveal();

  const probes = deps.postPaintProbes ?? [];
  const postPaintSettled = Promise.allSettled(
    probes.map((probe) => Promise.resolve().then(() => probe())),
  );

  return {
    shell,
    seededEnv,
    server,
    revealFallbackFired,
    postPaintSettled,
  };
}
