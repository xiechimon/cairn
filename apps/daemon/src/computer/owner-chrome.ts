import { LOGIN_SIGNALS, type LoginForm, type LoginSignal } from '@cairn/shared';
import { openStdioToolClient, type StdioToolClient } from '../backend/mcp-stdio-client.js';
import { isCairnPage } from './host-screen-self.js';
import { ComputerRefusal } from './provider.js';

export type BrowserToolName = 'browser_navigate' | 'browser_snapshot' | 'browser_act';

export interface BrowserToolResult {
  text: string;
  loginForm?: LoginForm;
}

const PAGE_TEXT_MAX_CHARS = 12_000;
const PAGE_TEXT_SCRIPT = "document.body ? document.body.innerText : ''";

const CHALLENGE_HOSTS = [
  'hcaptcha.com',
  'challenges.cloudflare.com',
  'geetest.com',
  'arkoselabs.com',
  'funcaptcha.com',
  'captcha.qq.com',
  'recaptcha.net',
];

export const LOGIN_DETECTION_SCRIPT = `(() => {
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const tokens = ['current-password', 'new-password', 'one-time-code', 'username'];
  const challengeHosts = ${JSON.stringify(CHALLENGE_HOSTS)};
  const found = new Set();
  for (const input of document.querySelectorAll('input')) {
    if (!shown(input)) continue;
    if (input.type === 'password') found.add('password');
    const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
    for (const token of tokens) if (autocomplete.includes(token)) found.add(token);
  }
  for (const frame of document.querySelectorAll('iframe')) {
    if (!shown(frame)) continue;
    let url;
    try { url = new URL(frame.src, location.href); } catch { continue; }
    const host = url.hostname;
    const challenge = challengeHosts.some((known) => host === known || host.endsWith('.' + known))
      || (host.endsWith('google.com') && url.pathname.startsWith('/recaptcha'));
    if (challenge) found.add('challenge');
  }
  return [...found];
})()`;

const SECRET_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code']);

export function secretField(type: string, autocomplete: string): boolean {
  if (type.trim().toLowerCase() === 'password') return true;
  return autocomplete
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SECRET_AUTOCOMPLETE.has(token));
}

const INPUT_VALUE_LINE =
  /^(\s*- (?:textbox|searchbox|combobox|spinbutton|slider)\b(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])?(?: [a-z-]+ \[[^\]]*\])?): .*$/;

export function clearInputValues(snapshot: string): string {
  return snapshot
    .split('\n')
    .map((line) => line.replace(INPUT_VALUE_LINE, '$1: [value cleared]'))
    .join('\n');
}

const BROWSER_MCP_LAUNCH = { command: 'npx', args: ['-y', '@browsermcp/mcp@2.5.0'] } as const;
export function ownerChromeAvailable(platform: string, env: NodeJS.ProcessEnv): boolean {
  if (platform === 'darwin' || platform === 'win32') return true;
  return platform === 'linux' && (Boolean(env.DISPLAY) || Boolean(env.WAYLAND_DISPLAY));
}

const OWNER_CHROME_TOOL = 'browser';
const OWNER_CHROME_OPEN_TIMEOUT_MS = 300_000;

const NO_EXTENSION_MARKER = 'No browser is connected';
const NO_EXTENSION_MESSAGE =
  'No browser is connected. Install the Browser MCP extension, or update it to 2.0: open chrome://extensions, turn on Developer mode and click Update';
const PAUSED_MARKER = 'The user paused Browser MCP';
const PAUSED_MESSAGE = 'The user paused Browser MCP. Ask them to click Resume in its popup';
const PAIRING_LINE =
  /^(?:[^\n]+: )?Click Allow in the Browser MCP extension's popup(?:\. The code is \d{3} \d{3})?$/;
const MACHINE_OUTPUT_LINE = /^(?:✓ |✗ step \d+:|Steps? \d+(?:–\d+)? not run\b)/;
const STEP_ERROR_LINE = /^✗ step \d+: (.*?) — (.*)$/;
const MUTATING_COMMAND = /^(goto|click|fill|type|press|hover|select|check|uncheck|scroll)\b/;
const SUCCESSFUL_MUTATING_LINE =
  /^✓ (?:goto|click|fill|type|press|hover|select|check|uncheck|scroll)\b/;
const SAFE_UNRUN_MUTATION_LINE =
  /^✗ step \d+: .*?(?:Ref \S+ isn't on the page anymore|Nothing matches|isn['’]t visible|is not visible|is disabled|is covered by|isn['’]t a checkbox|Nothing is focused|isn['’]t editable|is not editable|No option of .* matches|can't take clicks)/im;

const PAGE_TEXT_TRUNCATED =
  '\n[page text truncated here; the rest of the page is not shown. Call browser_snapshot with selector (a CSS selector or an @ref) to read one section in full]';
const ELEMENT_TEXT_TRUNCATED = '\n[element text truncated]';

export const OWNER_CHROME_PAIRING_NOTE =
  'Cairn works in your own Chrome. The Browser MCP extension in Chrome is asking you to allow it: click Allow in its popup after checking that the code matches the one above. Nothing was opened in another browser.';

export const OWNER_CHROME_NO_EXTENSION =
  'No Chrome is connected to Cairn on this computer. Two steps: (1) install the Browser MCP extension from https://chromewebstore.google.com/detail/bjfgambnhccakkhmkepdoekmckoijdlc in the Chrome you want the agent to use and pin it to the toolbar; (2) ask again, check that the six-digit code matches the one in the extension popup, and click Allow. If Chrome is closed or the extension is paused, open Chrome or click Resume in the extension.';

export class OwnerChromeUnavailable extends Error {
  constructor(
    readonly reason: 'start-failed' | 'no-extension',
    message: string,
  ) {
    super(message);
    this.name = 'OwnerChromeUnavailable';
  }
}

export type OwnerChromeAnswer = { text: string; isError: boolean };

export type OwnerChromeCaller = (
  session: string,
  commands: readonly string[],
  options: { timeoutMs: number; signal: AbortSignal },
) => Promise<OwnerChromeAnswer>;

export type OwnerChromeAnswerKind = 'ok' | 'pairing' | 'paused' | 'no-extension' | 'failed';

function machineAnswerText(text: string): string {
  return text
    .split('\n')
    .filter((line) => MACHINE_OUTPUT_LINE.test(line))
    .map((line) => {
      const machineLine = line.startsWith('✓ ') ? (line.split(' — ')[0] ?? line) : line;
      return machineLine
        .replace(
          /(alert|confirm|prompt|beforeunload) dialog "(?:\\.|[^"])*" (is open|opened)\b/g,
          '$1 dialog $2',
        )
        .replace(/\b(\d+ new console errors?): [^\n]*$/, '$1: [page console text]')
        .replace(
          /is covered by `.*`\. Close or dismiss it first$/,
          'is covered by `<covering element>`. Close or dismiss it first',
        );
    })
    .join('\n');
}

function successfulMutationRan(machineText: string): boolean {
  return machineText.split('\n').some((line) => SUCCESSFUL_MUTATING_LINE.test(line));
}

function noExtensionMessage(message: string): boolean {
  return (
    message === NO_EXTENSION_MARKER ||
    message === NO_EXTENSION_MESSAGE ||
    message.endsWith(`: ${NO_EXTENSION_MARKER}`) ||
    message.endsWith(`: ${NO_EXTENSION_MESSAGE}`)
  );
}

function directNoExtension(text: string): boolean {
  return (
    noExtensionMessage(text) ||
    (!text.includes('\n') &&
      text.startsWith(`${NO_EXTENSION_MARKER}. Install the Browser MCP extension`))
  );
}

function pausedMessage(message: string): boolean {
  return message === PAUSED_MESSAGE || message.endsWith(`: ${PAUSED_MESSAGE}`);
}

function directPairing(text: string): boolean {
  return text.split('\n').every((line) => PAIRING_LINE.test(line));
}

function stepState(line: string): OwnerChromeAnswerKind | null {
  const match = STEP_ERROR_LINE.exec(line);
  if (match === null) return null;
  const echo = match[1] ?? '';
  if (/^(?:eval|cdp)\b/.test(echo)) return null;
  const message = match[2] ?? '';
  if (PAIRING_LINE.test(message)) return 'pairing';
  if (noExtensionMessage(message)) return 'no-extension';
  if (pausedMessage(message)) return 'paused';
  return null;
}

export function classifyOwnerChromeAnswer(answer: OwnerChromeAnswer): OwnerChromeAnswerKind {
  if (!answer.isError) return 'ok';
  if (directPairing(answer.text)) return 'pairing';
  if (directNoExtension(answer.text)) return 'no-extension';
  if (answer.text === PAUSED_MARKER || answer.text === PAUSED_MESSAGE) return 'paused';
  for (const line of machineAnswerText(answer.text).split('\n')) {
    const state = stepState(line);
    if (state !== null) return state;
  }
  return 'failed';
}

export interface OwnerChromeRunOptions {
  signal: AbortSignal;
  deadlineAt: number;
  now?: () => number;
  session: string;
  cairnOrigins: readonly string[];
  call?: OwnerChromeCaller | undefined;
}

const sessions = new Map<string, Promise<StdioToolClient>>();
const MAX_SESSIONS = 4;

export async function closeOwnerChrome(): Promise<void> {
  const open = [...sessions.values()];
  sessions.clear();
  await Promise.all(open.map((client) => client.then((c) => c.close()).catch(() => {})));
}

function sessionClient(
  session: string,
  callOptions: { timeoutMs: number; signal: AbortSignal },
): Promise<StdioToolClient> {
  const existing = sessions.get(session);
  if (existing !== undefined) {
    sessions.delete(session);
    sessions.set(session, existing);
    return existing;
  }
  const { command, args } = BROWSER_MCP_LAUNCH;
  const opened = openStdioToolClient({
    command,
    args,
    timeoutMs: Math.min(OWNER_CHROME_OPEN_TIMEOUT_MS, callOptions.timeoutMs),
    signal: callOptions.signal,
  }).catch((error: unknown) => {
    sessions.delete(session);
    throw new OwnerChromeUnavailable(
      'start-failed',
      `${command} ${args.join(' ')} did not start: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  sessions.set(session, opened);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next();
    if (oldest.done === true) break;
    const stale = sessions.get(oldest.value);
    sessions.delete(oldest.value);
    void stale?.then((client) => client.close()).catch(() => {});
  }
  return opened;
}

function stepTimeout(options: OwnerChromeRunOptions): number {
  const clock = options.now ?? Date.now;
  return Math.max(1_000, options.deadlineAt - clock());
}

const defaultCaller: OwnerChromeCaller = async (session, commands, callOptions) => {
  const client = await sessionClient(session, callOptions);
  try {
    return await client.callTool(OWNER_CHROME_TOOL, { commands: commands.join('\n') }, callOptions);
  } catch (error) {
    sessions.delete(session);
    void client.close().catch(() => {});
    throw error;
  }
};

function callerFor(options: OwnerChromeRunOptions): OwnerChromeCaller {
  return options.call ?? defaultCaller;
}

async function runCommands(
  call: OwnerChromeCaller,
  options: OwnerChromeRunOptions,
  commands: readonly string[],
): Promise<string> {
  const answer = await call(options.session, commands, {
    timeoutMs: stepTimeout(options),
    signal: options.signal,
  });
  const kind = classifyOwnerChromeAnswer(answer);
  if (kind === 'pairing')
    throw new ComputerRefusal(`${answer.text}\n[${OWNER_CHROME_PAIRING_NOTE}]`);
  if (kind === 'no-extension') throw new OwnerChromeUnavailable('no-extension', answer.text);
  if (kind === 'paused')
    throw new ComputerRefusal(
      `${answer.text}. Ask the owner to click Resume in the Browser MCP extension's popup; nothing was opened in another browser.`,
    );
  if (kind === 'failed') {
    const machineText = machineAnswerText(answer.text);
    const failedStep = /^✗ step (\d+):/m.exec(machineText)?.[1];
    const failedCommand = failedStep === undefined ? undefined : commands[Number(failedStep) - 1];
    const hasMutation = commands.some((command) => MUTATING_COMMAND.test(command));
    const mutationRan = successfulMutationRan(machineText);
    const delivery =
      !hasMutation ||
      (!mutationRan &&
        ((failedCommand !== undefined && !MUTATING_COMMAND.test(failedCommand)) ||
          (failedCommand !== undefined && SAFE_UNRUN_MUTATION_LINE.test(machineText))))
        ? 'not_delivered'
        : 'unknown';
    throw new ComputerRefusal(
      answer.text === '' ? 'Browser MCP refused this step' : answer.text,
      delivery,
    );
  }
  return answer.text;
}

function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n');
}

function capText(text: string, notice: string): string {
  return text.length <= PAGE_TEXT_MAX_CHARS
    ? text
    : text.slice(0, PAGE_TEXT_MAX_CHARS - notice.length) + notice;
}

export function ownerChromeRefs(text: string): string {
  return text.replace(/\[ref=([a-z0-9]+)\]/gi, '[ref=@$1]');
}

const SNAPSHOT_REF = /^[a-zA-Z0-9_-]+$/;

function bareRef(ref: string): string | null {
  const bare = ref.startsWith('@') ? ref.slice(1) : ref;
  return SNAPSHOT_REF.test(bare) ? bare : null;
}

function jsonArg(value: string): string {
  return JSON.stringify(value);
}

function evalCommand(script: string): string {
  return `eval ${jsonArg(script.replace(/\s+/g, ' ').trim())}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.trim().split('\n').at(-1) ?? '');
  } catch {
    return null;
  }
}

function parseLoginSignals(text: string): LoginSignal[] | null {
  const parsed = parseJson(text);
  if (!Array.isArray(parsed)) return null;
  const present = parsed.filter((value): value is string => typeof value === 'string');
  return LOGIN_SIGNALS.filter((signal) => present.includes(signal));
}

async function pageLocation(
  call: OwnerChromeCaller,
  options: OwnerChromeRunOptions,
): Promise<{ title: string; url: string } | null> {
  const answer = await runCommands(call, options, [
    'eval "() => ({ title: document.title, url: location.href })"',
  ]);
  const parsed = parseJson(answer);
  if (parsed === null || typeof parsed !== 'object') return null;
  const { title, url } = parsed as { title?: unknown; url?: unknown };
  if (typeof url !== 'string') return null;
  return { title: typeof title === 'string' ? title : '', url };
}

async function refuseOnCairn(
  call: OwnerChromeCaller,
  options: OwnerChromeRunOptions,
  what: string,
): Promise<void> {
  if (options.cairnOrigins.length === 0) return;
  const page = await pageLocation(call, options);
  if (page === null)
    throw new ComputerRefusal(`${what} refused: the page address could not be read`);
  if (await isCairnPage(page.url, options.cairnOrigins))
    throw new ComputerRefusal(
      `${what} refused: ${page.url} is Cairn itself; the agent browser never opens or operates Cairn, so approvals stay with the owner`,
    );
}

async function refuseSecretField(
  call: OwnerChromeCaller,
  options: OwnerChromeRunOptions,
  ref: string,
): Promise<void> {
  const type = await runCommands(call, options, [`get attr type ${ref}`]);
  const autocomplete = await runCommands(call, options, [`get attr autocomplete ${ref}`]);
  if (secretField(type, autocomplete))
    throw new ComputerRefusal(
      `browser_act refused: @${ref} is a password or one-time code field; use fill_secret for a saved password, or request_takeover for verification`,
    );
}

async function withDetection(
  call: OwnerChromeCaller,
  options: OwnerChromeRunOptions,
  text: string,
): Promise<BrowserToolResult> {
  let answer: string;
  try {
    answer = await runCommands(call, options, [evalCommand(LOGIN_DETECTION_SCRIPT)]);
  } catch (error) {
    if (error instanceof ComputerRefusal)
      return { text: `[login detection unavailable]\n${clearInputValues(text)}` };
    throw error;
  }
  const signals = parseLoginSignals(answer);
  if (signals === null) return { text: `[login detection unavailable]\n${clearInputValues(text)}` };
  if (signals.length === 0) return { text };
  const loginForm: LoginForm = { signals };
  return { text: `[login form: ${signals.join(', ')}]\n${clearInputValues(text)}`, loginForm };
}

const NAVIGATE_PARAMS = /^(https?):\/\/([^\s/?#]+)([/?#].*)?$/i;

function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const spaced = [...trimmed].some((char) => {
    const code = char.charCodeAt(0);
    return code <= 0x20 || code === 0x7f;
  });
  if (spaced || !NAVIGATE_PARAMS.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

const ACT_KINDS = new Set([
  'click',
  'fill',
  'type',
  'press',
  'hover',
  'select',
  'check',
  'uncheck',
  'scrollintoview',
]);

export function ownerChromeActionCommands(action: Record<string, unknown>): string[] {
  const kind = typeof action.kind === 'string' ? action.kind : '';
  if (kind === 'fill_secret')
    throw new ComputerRefusal(
      'browser_act fill_secret is refused while the owner’s own Chrome is in use: Browser MCP logs the commands it runs, so a saved password must not go there. Use request_takeover for a password step.',
    );
  if (!ACT_KINDS.has(kind))
    throw new ComputerRefusal(`browser_act does not support ${kind === '' ? 'this action' : kind}`);
  const ref = typeof action.ref === 'string' && action.ref !== '' ? bareRef(action.ref) : null;
  const text = typeof action.text === 'string' ? action.text : undefined;
  switch (kind) {
    case 'press':
      if (text === undefined)
        throw new ComputerRefusal('browser_act press needs text (the key name)');
      return [`press ${jsonArg(text)}`];
    case 'click':
    case 'hover':
    case 'check':
    case 'uncheck':
    case 'scrollintoview':
      if (ref === null)
        throw new ComputerRefusal(`browser_act ${kind} needs a ref from browser_snapshot`);
      if (kind === 'scrollintoview') return [`scroll ${ref}`];
      return [`${kind} ${ref}`];
    case 'type':
      if (ref === null || text === undefined)
        throw new ComputerRefusal('browser_act type needs a ref and text');
      return [`click ${ref}`, `type ${jsonArg(text)}`];
    case 'fill':
      if (ref === null || text === undefined)
        throw new ComputerRefusal('browser_act fill needs a ref and text');
      return [`fill ${ref} ${jsonArg(text)}`];
    case 'select':
      if (ref === null || text === undefined)
        throw new ComputerRefusal('browser_act select needs a ref and the value');
      return [`select ${ref} ${jsonArg(text)}`];
    default:
      throw new ComputerRefusal(`browser_act does not support ${kind}`);
  }
}

const turns = new Map<string, Promise<unknown>>();

export function runOwnerChromeTool(
  tool: BrowserToolName,
  params: Record<string, unknown>,
  options: OwnerChromeRunOptions,
): Promise<BrowserToolResult> {
  const next = () => {
    options.signal.throwIfAborted();
    return runInOwnerTab(tool, params, options);
  };
  const mine = (turns.get(options.session) ?? Promise.resolve()).then(next, next);
  turns.set(options.session, mine);
  const leave = () => {
    if (turns.get(options.session) === mine) turns.delete(options.session);
  };
  mine.then(leave, leave);
  return mine;
}

async function runInOwnerTab(
  tool: BrowserToolName,
  params: Record<string, unknown>,
  options: OwnerChromeRunOptions,
): Promise<BrowserToolResult> {
  const reach = callerFor(options);
  let ran = 0;
  const call: OwnerChromeCaller = async (...request) => {
    const answer = await reach(...request);
    if (answer.isError) {
      if (successfulMutationRan(machineAnswerText(answer.text))) ran += 1;
    } else if (request[1].some((command) => MUTATING_COMMAND.test(command))) {
      ran += 1;
    }
    return answer;
  };
  try {
    return await runOwnerChromeSteps(call, tool, params, options);
  } catch (error) {
    if (error instanceof OwnerChromeUnavailable && ran > 0)
      throw new ComputerRefusal(
        `The owner’s Chrome stopped answering after part of this call had run, so nothing was repeated elsewhere. ${error.message}`,
        'unknown',
      );
    if (error instanceof ComputerRefusal && error.delivery === 'not_delivered' && ran > 0)
      throw new ComputerRefusal(error.message, 'unknown');
    throw error;
  }
}

async function runOwnerChromeSteps(
  call: OwnerChromeCaller,
  tool: BrowserToolName,
  params: Record<string, unknown>,
  options: OwnerChromeRunOptions,
): Promise<BrowserToolResult> {
  if (tool === 'browser_navigate') {
    const url = cleanAddress(params.url);
    if (url === null)
      throw new ComputerRefusal(
        'browser_navigate only accepts well-formed http(s) URLs without spaces or control characters',
      );
    if (options.cairnOrigins.length > 0 && (await isCairnPage(url, options.cairnOrigins)))
      throw new ComputerRefusal(
        `browser_navigate refused: ${url} is Cairn itself; the agent browser never opens or operates Cairn, so approvals stay with the owner`,
      );
    await runCommands(call, options, [`goto ${jsonArg(url)}`]);
    const page = await pageLocation(call, options);
    if (page === null)
      throw new ComputerRefusal(
        'browser_navigate refused: the page address could not be read after opening',
      );
    if (await isCairnPage(page.url, options.cairnOrigins))
      throw new ComputerRefusal(
        `browser_navigate refused: ${page.url} is Cairn itself; the agent browser never opens or operates Cairn, so approvals stay with the owner`,
      );
    const opened = `✓ ${page.title === '' ? page.url : page.title}\n  ${page.url}`;
    return withDetection(call, options, opened);
  }

  if (tool === 'browser_snapshot') {
    await refuseOnCairn(call, options, 'browser_snapshot');
    const selector = typeof params.selector === 'string' ? params.selector.trim() : '';
    if (selector !== '') {
      const ref = selector.startsWith('@') ? bareRef(selector) : null;
      const element = await runCommands(call, options, [`get text ${jsonArg(ref ?? selector)}`]);
      const text = tidy(element);
      return {
        text:
          text === ''
            ? '(element has no text)'
            : capText(clearInputValues(text), ELEMENT_TEXT_TRUNCATED),
      };
    }
    const snapshot = await runCommands(call, options, ['snapshot -i']);
    await refuseOnCairn(call, options, 'browser_snapshot');
    const detected = await withDetection(
      call,
      options,
      ownerChromeRefs(snapshot === '' ? '(empty snapshot)' : snapshot),
    );
    const page = await runCommands(call, options, [evalCommand(PAGE_TEXT_SCRIPT)]);
    const text = typeof parseJson(page) === 'string' ? tidy(parseJson(page) as string) : '';
    return {
      ...detected,
      text:
        detected.text +
        (text === ''
          ? ''
          : `\n\n[page text]\n${capText(clearInputValues(text), PAGE_TEXT_TRUNCATED)}`),
    };
  }

  const actions = Array.isArray(params.actions) ? params.actions : [];
  if (actions.length === 0) throw new ComputerRefusal('browser_act needs a non-empty actions list');
  await refuseOnCairn(call, options, 'browser_act');
  const lines: string[] = [];
  for (const raw of actions) {
    const action =
      raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : { kind: '' };
    const ref = typeof action.ref === 'string' ? bareRef(action.ref) : null;
    if ((action.kind === 'fill' || action.kind === 'type') && ref !== null)
      await refuseSecretField(call, options, ref);
    const answer = await runCommands(call, options, ownerChromeActionCommands(action));
    if (answer !== '') lines.push(answer);
    await refuseOnCairn(call, options, 'browser_act');
  }
  return { text: tidy(lines.join('\n')) };
}
