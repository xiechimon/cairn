import { HttpError } from '../lib/errors.js';
import type { HcClient, HcMcpServerEntry } from './hc-client.js';
import { validateTerminalName } from './hc-harness.js';

export interface HcDesktopDriverStatus {
  installed: boolean;
  running: boolean;
  binPath: string | null;
  statusText: string;
}

export function buildCuaDriverMcpEntry(): HcMcpServerEntry {
  return { type: 'stdio', command: 'cua-driver', args: ['mcp'] };
}

const CUA_PROBE_LINE =
  'b=$(command -v cua-driver || true); if [ -z "$b" ] && [ -x "$HOME/.local/bin/cua-driver" ]; then b="$HOME/.local/bin/cua-driver"; fi; if [ -z "$b" ]; then echo "NOT_INSTALLED"; exit 0; fi; echo "BIN:$b"; "$b" status 2>&1 || true';

export async function probeCuaDriver(
  client: Pick<HcClient, 'execCommand'>,
  machine?: string | undefined,
): Promise<HcDesktopDriverStatus> {
  if (machine !== undefined) validateTerminalName(machine);
  const res = await client.execCommand({
    line: CUA_PROBE_LINE,
    ...(machine !== undefined ? { on: machine } : {}),
    timeout: 15,
  });
  const text = `${res.stdout}\n${res.stderr}`;
  const binMatch = /^BIN:(\S+)$/m.exec(text);
  if (binMatch === null || text.includes('NOT_INSTALLED')) {
    return { installed: false, running: false, binPath: null, statusText: 'not installed' };
  }
  const statusText = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('BIN:'))
    .join(' ');
  const negated = /\bnot\s+running\b|\bstopped\b|\bnot\s+started\b|\binactive\b/i.test(statusText);
  const positive = /\brunning\b|\blistening\b|\bserving\b|\bstarted\b|\bactive\b/i.test(statusText);
  return {
    installed: true,
    running: positive && !negated,
    binPath: binMatch[1] ?? null,
    statusText: statusText === '' ? 'installed' : statusText,
  };
}

export async function startCuaDriverHost(
  client: Pick<HcClient, 'execCommand' | 'spawnTerminal'>,
  input: { teamId: string; machine?: string | undefined },
): Promise<{ status: HcDesktopDriverStatus; terminalTarget?: string; mcpEntry: HcMcpServerEntry }> {
  if (input.machine !== undefined) validateTerminalName(input.machine);
  const status = await probeCuaDriver(client, input.machine);
  if (!status.installed) {
    throw new HttpError(
      400,
      'cua-driver is not installed on target machine; install via https://cua.ai/driver/install.sh',
    );
  }
  let terminalTarget: string | undefined;
  if (!status.running) {
    const spawned = await client.spawnTerminal({
      machine: input.machine,
      argv: ['cua-driver', 'serve'],
      labels: { cairn_team_id: input.teamId, cairn_desktop_host: 'cua-driver' },
      keep: true,
    });
    terminalTarget =
      input.machine !== undefined && !spawned.address.includes('/')
        ? `${input.machine}/${spawned.address}`
        : spawned.address;
  }
  return {
    status,
    ...(terminalTarget !== undefined ? { terminalTarget } : {}),
    mcpEntry: buildCuaDriverMcpEntry(),
  };
}
