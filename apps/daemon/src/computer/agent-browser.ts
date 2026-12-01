import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { LOGIN_SIGNALS, type LoginForm, type LoginSignal } from '@cairn/shared';
import { childEnv } from '../child-env.js';
import { isCairnPage } from './host-screen-self.js';
import { ComputerRefusal } from './provider.js';

export type BrowserToolName = 'browser_navigate' | 'browser_snapshot' | 'browser_act';

export interface BrowserToolResult {
  text: string;
  loginForm?: LoginForm;
}

export interface AgentBrowserInstall {
  binary: string;
  chrome: string;
  profilesRoot: string;
}

export interface AgentBrowserExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type AgentBrowserExec = (
  install: AgentBrowserInstall,
  args: readonly string[],
  options: { timeoutMs: number; signal: AbortSignal },
) => Promise<AgentBrowserExecResult>;

export class AgentBrowserUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentBrowserUnavailable';
  }
}

const PAGE_TEXT_MAX_CHARS = 12_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const PAGE_TEXT_SCRIPT = "document.body ? document.body.innerText : ''";
const WHERE_SCRIPT = '({ title: document.title, url: location.href })';
const FOCUSED_SCRIPT =
  '({ type: document.activeElement.type || "", autocomplete: document.activeElement.autocomplete || "" })';
const PAGE_TEXT_TRUNCATED =
  '\n[page text truncated here; the rest of the page is not shown. Call browser_snapshot with selector (a CSS selector or an @ref) to read one section in full]';
const ELEMENT_TEXT_TRUNCATED = '\n[element text truncated]';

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

const INPUT_ROLE_LINE = /^\s*-?\s*(?:textbox|searchbox|spinbutton|slider)\b/;

export function clearInputValues(snapshot: string): string {
  return snapshot
    .split('\n')
    .map((line) =>
      INPUT_ROLE_LINE.test(line) ? line.replace(/(\[[^\]]*\]):.*$/, '$1: [value cleared]') : line,
    )
    .join('\n');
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

interface PlannedAction {
  kind: string;
  ref?: string;
  text?: string;
}

export function agentBrowserActionPlan(raw: unknown): PlannedAction[] {
  const actions = Array.isArray(raw) ? raw : [];
  if (actions.length === 0) throw new ComputerRefusal('browser_act needs a non-empty actions list');
  return actions.map((item) => {
    const action =
      item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const kind = typeof action.kind === 'string' ? action.kind : '';
    if (kind === 'fill_secret')
      throw new ComputerRefusal(
        'browser_act fill_secret is not available in the agent browser: a saved password must not pass through the agent. Hand the sign-in to the owner with browser_navigate handoff "signin".',
      );
    if (!ACT_KINDS.has(kind))
      throw new ComputerRefusal(
        `browser_act does not support ${kind === '' ? 'this action' : kind}`,
      );
    const ref =
      typeof action.ref === 'string' ? /^@?(e\d+)$/.exec(action.ref.trim())?.[1] : undefined;
    const text = typeof action.text === 'string' ? action.text : undefined;
    if (kind !== 'press' && ref === undefined)
      throw new ComputerRefusal(`browser_act ${kind} needs a ref from browser_snapshot`);
    if (['fill', 'type', 'press', 'select'].includes(kind) && text === undefined)
      throw new ComputerRefusal(
        kind === 'press'
          ? 'browser_act press needs text (the key name)'
          : `browser_act ${kind} needs text`,
      );
    return {
      kind,
      ...(ref === undefined ? {} : { ref: `@${ref}` }),
      ...(text === undefined ? {} : { text }),
    };
  });
}

const NAVIGATE_ADDRESS = /^(https?):\/\/([^\s/?#]+)([/?#].*)?$/i;

export function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const spaced = [...trimmed].some((char) => {
    const code = char.charCodeAt(0);
    return code <= 0x20 || code === 0x7f;
  });
  if (spaced || !NAVIGATE_ADDRESS.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export function agentBrowserSessionName(session: string): string {
  return `cairn-${createHash('sha1').update(session).digest('hex').slice(0, 10)}`;
}

export const execAgentBrowser: AgentBrowserExec = (install, args, options) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      install.binary,
      [...args],
      {
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: childEnv({
          AGENT_BROWSER_EXECUTABLE_PATH: install.chrome,
          AGENT_BROWSER_ALLOWED_DOMAINS: undefined,
          AGENT_BROWSER_PROFILE: undefined,
          AGENT_BROWSER_SESSION: undefined,
          AGENT_BROWSER_HEADED: undefined,
        }),
      },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ stdout, stderr, exitCode: 0 });
        const code = (error as { code?: unknown }).code;
        if (code === 'ENOENT' || code === 'EACCES') return reject(error);
        if (options.signal.aborted) return reject(error);
        resolve({ stdout, stderr, exitCode: typeof code === 'number' ? code : null });
      },
    );
    child.stdin?.end();
  });

export interface AgentBrowserRunOptions {
  install: AgentBrowserInstall;
  signal: AbortSignal;
  deadlineAt: number;
  now?: () => number;
  session: string;
  cairnOrigins: readonly string[];
  exec?: AgentBrowserExec;
}

interface CliAnswer {
  ok: boolean;
  data: Record<string, unknown>;
  error: string;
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

function loginSignals(value: unknown): LoginSignal[] | null {
  if (!Array.isArray(value)) return null;
  const present = value.filter((item): item is string => typeof item === 'string');
  return LOGIN_SIGNALS.filter((signal) => present.includes(signal));
}

function withLogin(text: string, signals: LoginSignal[] | null): BrowserToolResult {
  if (signals === null) return { text: `[login detection unavailable]\n${clearInputValues(text)}` };
  if (signals.length === 0) return { text: clearInputValues(text) };
  const loginForm: LoginForm = { signals };
  return { text: `[login form: ${signals.join(', ')}]\n${clearInputValues(text)}`, loginForm };
}

function locationOf(value: unknown): { title: string; url: string } | null {
  if (value === null || typeof value !== 'object') return null;
  const { title, url } = value as { title?: unknown; url?: unknown };
  return typeof url === 'string' ? { title: typeof title === 'string' ? title : '', url } : null;
}

const turns = new Map<string, Promise<unknown>>();
const headedSessions = new Set<string>();
const openedSessions = new Map<string, AgentBrowserInstall>();

class Session {
  readonly name: string;

  constructor(private readonly options: AgentBrowserRunOptions) {
    this.name = agentBrowserSessionName(options.session);
    openedSessions.set(this.name, options.install);
  }

  private timeout(): number {
    const clock = this.options.now ?? Date.now;
    return Math.max(1_000, this.options.deadlineAt - clock());
  }

  async call(args: readonly string[], ran: boolean): Promise<CliAnswer> {
    const { install } = this.options;
    const exec = this.options.exec ?? execAgentBrowser;
    const result = await exec(
      install,
      [
        '--session',
        this.name,
        '--profile',
        join(install.profilesRoot, this.name),
        ...(headedSessions.has(this.name) ? ['--headed'] : []),
        '--json',
        ...args,
      ],
      { timeoutMs: this.timeout(), signal: this.options.signal },
    ).catch((error: unknown) => {
      if (this.options.signal.aborted) throw error;
      throw new AgentBrowserUnavailable(
        error instanceof Error ? error.message.slice(0, 300) : String(error),
      );
    });
    const line = result.stdout
      .split('\n')
      .reverse()
      .find((candidate) => candidate.startsWith('{'));
    if (line === undefined) {
      const failure = tidy(result.stderr).slice(0, 300) || 'The agent browser did not answer';
      if (ran)
        throw new ComputerRefusal(
          `The agent browser stopped answering partway through this call. ${failure}`,
          'unknown',
        );
      throw new AgentBrowserUnavailable(failure);
    }
    try {
      const parsed = JSON.parse(line) as { success?: unknown; data?: unknown; error?: unknown };
      return {
        ok: parsed.success === true,
        data:
          parsed.data !== null && typeof parsed.data === 'object'
            ? (parsed.data as Record<string, unknown>)
            : {},
        error: typeof parsed.error === 'string' ? parsed.error : '',
      };
    } catch {
      throw new AgentBrowserUnavailable('The agent browser answered in an unknown format');
    }
  }

  async evaluate(script: string): Promise<unknown> {
    const answer = await this.call(['eval', script], false);
    if (!answer.ok) throw failure(answer.error, false);
    return answer.data.result;
  }

  async close(): Promise<void> {
    await this.call(['close'], false).catch((error: unknown) => {
      if (this.options.signal.aborted) throw error;
    });
  }

  setHeaded(headed: boolean): boolean {
    const was = headedSessions.has(this.name);
    if (headed) headedSessions.add(this.name);
    else headedSessions.delete(this.name);
    return was !== headed;
  }
}

function failure(message: string, ran: boolean): ComputerRefusal {
  const stale = /Unknown ref|Stale ref|Could not locate element/.test(message);
  return new ComputerRefusal(
    stale ? `${message}. Take a fresh browser_snapshot and use its refs.` : message.slice(0, 600),
    ran ? 'unknown' : 'not_delivered',
  );
}

async function refuseIfCairn(
  value: unknown,
  options: AgentBrowserRunOptions,
  what: string,
): Promise<{ title: string; url: string }> {
  const page = locationOf(value);
  if (page === null)
    throw new ComputerRefusal(`${what} refused: the page address could not be read`);
  if (options.cairnOrigins.length > 0 && (await isCairnPage(page.url, options.cairnOrigins)))
    throw new ComputerRefusal(
      `${what} refused: ${page.url} is Cairn itself; the agent browser never opens or operates Cairn, so approvals stay with the owner`,
    );
  return page;
}

export function runAgentBrowserTool(
  tool: BrowserToolName,
  params: Record<string, unknown>,
  options: AgentBrowserRunOptions,
): Promise<BrowserToolResult> {
  const next = () => {
    options.signal.throwIfAborted();
    return runTool(tool, params, options);
  };
  const mine = (turns.get(options.session) ?? Promise.resolve()).then(next, next);
  turns.set(options.session, mine);
  const leave = () => {
    if (turns.get(options.session) === mine) turns.delete(options.session);
  };
  mine.then(leave, leave);
  return mine;
}

const HANDOFF_SIGN_IN = 'signin';

async function runTool(
  tool: BrowserToolName,
  params: Record<string, unknown>,
  options: AgentBrowserRunOptions,
): Promise<BrowserToolResult> {
  const session = new Session(options);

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
    if (session.setHeaded(params.handoff === HANDOFF_SIGN_IN)) await session.close();
    const opened = await session.call(['open', url], false);
    if (!opened.ok) throw failure(opened.error, false);
    const page = await refuseIfCairn(
      await session.evaluate(WHERE_SCRIPT),
      options,
      'browser_navigate',
    );
    const login = await session.evaluate(LOGIN_DETECTION_SCRIPT);
    const shown = withLogin(
      `✓ ${page.title === '' ? page.url : page.title}\n  ${page.url}`,
      loginSignals(login),
    );
    return headedSessions.has(session.name)
      ? {
          ...shown,
          text: `${shown.text}\n[a visible browser window is open on that computer for the owner to sign in; tell the owner, end the turn, and call browser_navigate again without handoff once they say they are done]`,
        }
      : shown;
  }

  if (tool === 'browser_snapshot') {
    const selector = typeof params.selector === 'string' ? params.selector.trim() : '';
    await refuseIfCairn(await session.evaluate(WHERE_SCRIPT), options, 'browser_snapshot');
    if (selector !== '') {
      const answer = await session.call(['get', 'text', selector], false);
      if (!answer.ok) throw failure(answer.error, false);
      const element = tidy(typeof answer.data.text === 'string' ? answer.data.text : '');
      return {
        text:
          element === ''
            ? '(element has no text)'
            : capText(clearInputValues(element), ELEMENT_TEXT_TRUNCATED),
      };
    }
    const tree = await session.call(['snapshot', '-i'], false);
    if (!tree.ok) throw failure(tree.error, false);
    const snapshot = typeof tree.data.snapshot === 'string' ? tree.data.snapshot : '';
    const login = await session.evaluate(LOGIN_DETECTION_SCRIPT);
    const pageText = await session.evaluate(PAGE_TEXT_SCRIPT);
    const detected = withLogin(
      snapshot === '' ? '(empty snapshot)' : snapshot,
      loginSignals(login),
    );
    const text = typeof pageText === 'string' ? tidy(pageText) : '';
    return {
      ...detected,
      text:
        detected.text +
        (text === ''
          ? ''
          : `\n\n[page text]\n${capText(clearInputValues(text), PAGE_TEXT_TRUNCATED)}`),
    };
  }

  const actions = agentBrowserActionPlan(params.actions);
  await refuseIfCairn(await session.evaluate(WHERE_SCRIPT), options, 'browser_act');
  let ran = 0;
  for (const action of actions) {
    if ((action.kind === 'fill' || action.kind === 'type') && action.ref !== undefined) {
      const focused = await session.call(['focus', action.ref], ran > 0);
      if (!focused.ok) throw failure(focused.error, ran > 0);
      const kind = (await session.evaluate(FOCUSED_SCRIPT)) as {
        type?: string;
        autocomplete?: string;
      };
      if (secretField(kind?.type ?? '', kind?.autocomplete ?? ''))
        throw new ComputerRefusal(
          `browser_act refused: ${action.ref} is a password or one-time code field; hand a password or verification step to the owner with browser_navigate handoff "signin"`,
          ran > 0 ? 'unknown' : 'not_delivered',
        );
    }
    const argv = [
      action.kind,
      ...(action.ref === undefined ? [] : [action.ref]),
      ...(action.text === undefined ? [] : [action.text]),
    ];
    const done = await session.call(argv, ran > 0);
    if (!done.ok) throw failure(done.error, ran > 0);
    ran += 1;
  }
  const page = await refuseIfCairn(await session.evaluate(WHERE_SCRIPT), options, 'browser_act');
  return { text: `✓ ${ran} action${ran === 1 ? '' : 's'} done\n  ${page.url}` };
}

export async function finishAgentBrowserSessions(
  exec: AgentBrowserExec = execAgentBrowser,
): Promise<void> {
  const open = [...openedSessions];
  openedSessions.clear();
  headedSessions.clear();
  await Promise.all(
    open.map(([name, install]) =>
      exec(install, ['--session', name, 'close'], {
        timeoutMs: 15_000,
        signal: AbortSignal.timeout(15_000),
      }).catch(() => undefined),
    ),
  );
}
