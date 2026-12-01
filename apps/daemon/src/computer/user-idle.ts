import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const USER_IDLE_THRESHOLD_MS = 5_000;
const POLL_MS = 500;
const PROBE_TIMEOUT_MS = 3_000;
const NANOSECONDS_PER_MS = 1_000_000;

export interface UserIdleProbe {
  idleMs(): Promise<number | null>;
}

export interface UserIdleGate {
  probe: UserIdleProbe;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function parseDarwinIdleMs(output: string): number | null {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(output);
  return match?.[1] === undefined ? null : Math.floor(Number(match[1]) / NANOSECONDS_PER_MS);
}

const WINDOWS_IDLE_SCRIPT = `Add-Type @'
using System;using System.Runtime.InteropServices;
public static class Idle{[StructLayout(LayoutKind.Sequential)]struct L{public uint s;public uint t;}
[DllImport("user32.dll")]static extern bool GetLastInputInfo(ref L l);
public static uint Ms(){var l=new L();l.s=(uint)Marshal.SizeOf(l);GetLastInputInfo(ref l);return (uint)Environment.TickCount-l.t;}}
'@
[Idle]::Ms()`;

async function run(file: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(file, args, { timeout: PROBE_TIMEOUT_MS });
    return stdout;
  } catch {
    return null;
  }
}

export function createUserIdleProbe(platform: NodeJS.Platform = process.platform): UserIdleProbe {
  if (platform === 'darwin') {
    return {
      idleMs: async () => {
        const out = await run('ioreg', ['-r', '-d', '1', '-c', 'IOHIDSystem']);
        return out === null ? null : parseDarwinIdleMs(out);
      },
    };
  }
  if (platform === 'linux') {
    return {
      idleMs: async () => {
        const out = await run('xprintidle', []);
        const ms = out === null ? Number.NaN : Number(out.trim());
        return Number.isFinite(ms) ? ms : null;
      },
    };
  }
  if (platform === 'win32') {
    return {
      idleMs: async () => {
        const out = await run('powershell', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          WINDOWS_IDLE_SCRIPT,
        ]);
        const ms = out === null ? Number.NaN : Number(out.trim());
        return Number.isFinite(ms) ? ms : null;
      },
    };
  }
  return { idleMs: async () => null };
}

export async function waitForUserIdle(options: {
  probe: UserIdleProbe;
  deadlineAt: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}): Promise<'idle' | 'busy'> {
  for (;;) {
    const idle = await options.probe.idleMs();
    if (idle === null || idle >= USER_IDLE_THRESHOLD_MS) return 'idle';
    const untilIdle = USER_IDLE_THRESHOLD_MS - idle;
    if (options.now() + untilIdle > options.deadlineAt) return 'busy';
    await options.sleep(Math.min(POLL_MS, untilIdle));
  }
}

const REAL_INPUT_KINDS: readonly string[] = ['key', 'type', 'scroll'];

export function actionNeedsRealInput(tool: string, params: Record<string, unknown>): boolean {
  if (tool === 'computer_act') return true;
  if (tool !== 'user_computer_act') return false;
  const actions = Array.isArray(params.actions) ? params.actions : [];
  return actions.some((raw) => {
    const action = (raw ?? {}) as { kind?: unknown; element?: unknown };
    return (
      (typeof action.kind === 'string' && REAL_INPUT_KINDS.includes(action.kind)) ||
      (action.kind === 'click' && action.element === undefined)
    );
  });
}
