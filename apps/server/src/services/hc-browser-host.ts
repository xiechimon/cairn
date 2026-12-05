import { HttpError } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import {
  type HcBrowserSession,
  type HcClient,
  type HcMcpServerEntry,
  HcRpcError,
} from './hc-client.js';
import { validateTerminalName } from './hc-harness.js';

export type { HcBrowserSession };

export function buildHcBrowserMcpEntry(cdpUrl: string): HcMcpServerEntry {
  return {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '--cdp-endpoint', cdpUrl],
  };
}

export function buildHcBrowserLaunchArgv(input: {
  cdpPort: number;
  initialUrl?: string | undefined;
}): string[] {
  const url = input.initialUrl ?? '';
  const script = `ab=$(command -v agent-browser 2>/dev/null)
if [ -z "$ab" ]; then
  for c in "$HOME"/.cairn/tools/agent-browser/versions/*/agent-browser; do
    if [ -x "$c" ]; then ab="$c"; break; fi
  done
fi
if [ -n "$ab" ]; then
  exec "$ab" --headless --cdp-port ${input.cdpPort}${url !== '' ? ` '${url.replace(/'/g, `'\\''`)}'` : ''}
fi
chrome=$(command -v chromium 2>/dev/null || command -v chromium-browser 2>/dev/null || command -v google-chrome 2>/dev/null || command -v google-chrome-stable 2>/dev/null)
if [ -n "$chrome" ]; then
  exec "$chrome" --headless=new --remote-debugging-port=${input.cdpPort} --no-first-run --no-default-browser-check${url !== '' ? ` '${url.replace(/'/g, `'\\''`)}'` : ''}
fi
echo "no agent-browser or chrome found on this machine" >&2
exit 1`;
  return ['sh', '-lc', script];
}

export async function startHcBrowserHost(
  client: Pick<HcClient, 'spawnTerminal'>,
  input: {
    teamId: string;
    taskId?: string | undefined;
    machine?: string | undefined;
    cdpPort?: number | undefined;
    initialUrl?: string | undefined;
  },
): Promise<HcBrowserSession> {
  if (input.machine !== undefined) validateTerminalName(input.machine);
  const cdpPort = input.cdpPort ?? 9222;
  if (!Number.isInteger(cdpPort) || cdpPort < 1024 || cdpPort > 65535) {
    throw new HttpError(
      400,
      `invalid cdp port: ${String(input.cdpPort)} (expected integer 1024-65535)`,
    );
  }
  const spawned = await client.spawnTerminal({
    machine: input.machine,
    argv: buildHcBrowserLaunchArgv({ cdpPort, initialUrl: input.initialUrl }),
    labels: {
      cairn_team_id: input.teamId,
      cairn_browser_host: '1',
      ...(input.taskId !== undefined ? { cairn_task_id: input.taskId } : {}),
    },
    keep: true,
  });
  const terminalTarget =
    input.machine !== undefined && !spawned.address.includes('/')
      ? `${input.machine}/${spawned.address}`
      : spawned.address;
  const cdpUrl =
    input.machine !== undefined
      ? `http://${input.machine}:${cdpPort}`
      : `http://127.0.0.1:${cdpPort}`;
  return {
    id: newRecordId(),
    teamId: input.teamId,
    taskId: input.taskId,
    machine: input.machine ?? null,
    terminalTarget,
    cdpPort,
    cdpUrl,
    mcpEntry: buildHcBrowserMcpEntry(cdpUrl),
    startedAt: Date.now(),
  };
}

export async function stopHcBrowserHost(
  client: Pick<HcClient, 'killTerminal'>,
  session: Pick<HcBrowserSession, 'terminalTarget'>,
): Promise<void> {
  try {
    await client.killTerminal(session.terminalTarget);
  } catch (err) {
    if (err instanceof HcRpcError && err.kind === 'not_found') return;
    throw err;
  }
}
