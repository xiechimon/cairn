import { HttpError } from '../lib/errors.js';
import { type HcClient, type HcMcpServerEntry, HcRpcError } from './hc-client.js';
import { validateTerminalName } from './hc-harness.js';

export const CUA_PERMISSION_MODES = ['standard', 'bounded'] as const;
export type CuaPermissionMode = (typeof CUA_PERMISSION_MODES)[number];

export interface HcDesktopDriverStatus {
  installed: boolean;
  running: boolean;
  binPath: string | null;
  statusText: string;
}

export function buildCuaDriverMcpEntry(): HcMcpServerEntry {
  return { type: 'stdio', command: 'cua-driver', args: ['mcp'] };
}

const CUA_BOUNDED_TOOLS = [
  'agent_display',
  'bring_to_front',
  'browser_click',
  'browser_dialog',
  'browser_motion_policy',
  'browser_navigate',
  'browser_pointer',
  'browser_prepare',
  'browser_select',
  'browser_type',
  'check_for_update',
  'check_permissions',
  'click',
  'clipboard_read',
  'clipboard_write',
  'double_click',
  'drag',
  'end_session',
  'get_accessibility_tree',
  'get_agent_cursor_state',
  'get_browser_state',
  'get_config',
  'get_cursor_position',
  'get_desktop_state',
  'get_guide',
  'get_recording_state',
  'get_screen_size',
  'get_session',
  'get_window_state',
  'health_report',
  'hotkey',
  'invoke_menu',
  'launch_app',
  'list_apps',
  'list_sessions',
  'list_windows',
  'move_cursor',
  'page',
  'parse_visual_regions',
  'press_key',
  'right_click',
  'scroll',
  'set_agent_cursor_badge',
  'set_agent_cursor_enabled',
  'set_agent_cursor_motion',
  'set_agent_cursor_theme',
  'set_value',
  'set_window_frame',
  'start_session',
  'type_text',
  'verify_state',
  'zoom',
] as const;

export const CUA_BOUNDED_MANIFEST_PATH = '/tmp/cairn-cua-bounded-manifest.json';

const CUA_BOUNDED_MANIFEST = JSON.stringify({
  version: 1,
  mode: 'bounded',
  expires_after: '12h',
  idle_timeout: '2h',
  allow: { tools: CUA_BOUNDED_TOOLS },
});

const CUA_WRITE_MANIFEST_LINE = `printf '%s' '${CUA_BOUNDED_MANIFEST}' > ${CUA_BOUNDED_MANIFEST_PATH} && chmod 600 ${CUA_BOUNDED_MANIFEST_PATH}`;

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
  input: {
    teamId: string;
    machine?: string | undefined;
    permissionMode?: CuaPermissionMode | undefined;
  },
): Promise<{
  status: HcDesktopDriverStatus;
  terminalTarget?: string;
  mcpEntry: HcMcpServerEntry;
  permissionMode: CuaPermissionMode;
}> {
  if (input.machine !== undefined) validateTerminalName(input.machine);
  const mode = input.permissionMode ?? 'standard';
  const status = await probeCuaDriver(client, input.machine);
  if (!status.installed) {
    throw new HttpError(
      400,
      'cua-driver is not installed on target machine; install via https://cua.ai/driver/install.sh',
    );
  }
  let terminalTarget: string | undefined;
  if (!status.running) {
    if (mode === 'bounded') {
      await client.execCommand({
        line: CUA_WRITE_MANIFEST_LINE,
        ...(input.machine !== undefined ? { on: input.machine } : {}),
        timeout: 15,
      });
    }
    const argv = ['cua-driver', 'serve', '--permission-mode', mode];
    if (mode === 'bounded') {
      argv.push(
        '--capability-manifest',
        CUA_BOUNDED_MANIFEST_PATH,
        '--approve-capability-manifest',
      );
    }
    const spawned = await client.spawnTerminal({
      machine: input.machine,
      argv,
      env: { CUA_DRIVER_PERMISSION_MODE: mode },
      labels: {
        cairn_team_id: input.teamId,
        cairn_desktop_host: 'cua-driver',
        cairn_desktop_mode: mode,
      },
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
    permissionMode: mode,
  };
}

export async function stopCuaDriverHost(
  client: Pick<HcClient, 'listTerminals' | 'killTerminal'>,
  input: { machine?: string | undefined },
): Promise<{ stopped: number }> {
  if (input.machine !== undefined) validateTerminalName(input.machine);
  const terminals = await client.listTerminals(false);
  const prefix = input.machine === undefined ? null : `${input.machine.toLowerCase()}/`;
  const matches = terminals.filter((terminal) => {
    if (terminal.labels?.cairn_desktop_host !== 'cua-driver') return false;
    if (prefix === null) return true;
    return terminal.address.toLowerCase().startsWith(prefix);
  });
  let stopped = 0;
  for (const terminal of matches) {
    try {
      await client.killTerminal(terminal.address);
      stopped += 1;
    } catch (err) {
      if (err instanceof HcRpcError && err.kind === 'not_found') continue;
      throw err;
    }
  }
  return { stopped };
}
