import { type OwnBrowserSetup, repairOwnBrowserCommands } from '@cairn/shared';
import type {
  BrowserMcpAnswer,
  BrowserMcpClient,
  BrowserMcpImage,
  BrowserMcpOpener,
} from '../backend/browsermcp.js';

export type OwnBrowserOutcome =
  | { kind: 'done'; text: string; images: BrowserMcpImage[] }
  | { kind: 'failed'; text: string; ran: boolean }
  | { kind: 'setup'; setup: OwnBrowserSetup };

export interface OwnBrowser {
  run(
    session: string,
    commands: string,
    options: { timeoutMs: number; signal: AbortSignal },
  ): Promise<OwnBrowserOutcome>;
  killAll(): Promise<void>;
}

export class OwnBrowserStartFailed extends Error {
  constructor() {
    super('Browser MCP could not start on this computer');
    this.name = 'OwnBrowserStartFailed';
  }
}

const MAX_SESSIONS = 4;
const OPEN_TIMEOUT_MS = 30_000;

const NOT_CONNECTED_MESSAGES = [
  /^No browser is connected\b/,
  /^The Browser MCP extension is outdated\b/,
  /^The Browser MCP extension is newer than this server\b/,
  /^The extension \S+ tried to connect but isn't allowed\b/,
  /^(?:[^\n]+ )?disconnected from Browser MCP\b/,
];
const PAIRING_MESSAGE =
  /^(?:[^\n]+: )?Click Allow in the Browser MCP extension's popup(?:\. The code is (\d{3} \d{3}))?$/;
const PAUSED_MESSAGE = /^The user paused Browser MCP\b/;
const STEP_ERROR_LINE = /^✗ step \d+: (.*?) — (.*)$/;
const RAN_LINE = /^✓ /;

function setupOfMessage(message: string): OwnBrowserSetup | null {
  const pairing = PAIRING_MESSAGE.exec(message);
  if (pairing !== null) return { state: 'pairing', code: pairing[1] ?? null };
  if (PAUSED_MESSAGE.test(message)) return { state: 'paused' };
  if (NOT_CONNECTED_MESSAGES.some((pattern) => pattern.test(message)))
    return { state: 'not-connected' };
  return null;
}

export function classifyOwnBrowserAnswer(answer: BrowserMcpAnswer): OwnBrowserOutcome {
  if (!answer.isError) return { kind: 'done', text: answer.text, images: answer.images };
  const lines = answer.text.split('\n');
  const direct = lines.map(setupOfMessage);
  if (direct.length > 0 && direct.every((setup) => setup !== null)) {
    const pairing = direct.find((setup) => setup?.state === 'pairing');
    return { kind: 'setup', setup: pairing ?? (direct[0] as OwnBrowserSetup) };
  }
  const ran = lines.some((line) => RAN_LINE.test(line));
  for (const line of lines) {
    const step = STEP_ERROR_LINE.exec(line);
    const setup = step === null ? null : setupOfMessage(step[2] ?? '');
    if (setup !== null && !ran) return { kind: 'setup', setup };
  }
  return { kind: 'failed', text: answer.text, ran };
}

export function createOwnBrowser(open: BrowserMcpOpener): OwnBrowser {
  const sessions = new Map<string, Promise<BrowserMcpClient>>();

  async function clientFor(session: string, signal: AbortSignal): Promise<BrowserMcpClient> {
    const known = sessions.get(session);
    if (known !== undefined) {
      sessions.delete(session);
      sessions.set(session, known);
      return known;
    }
    const opened = open({ timeoutMs: OPEN_TIMEOUT_MS, signal });
    sessions.set(session, opened);
    opened.catch(() => {
      if (sessions.get(session) === opened) sessions.delete(session);
    });
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      const evicted = sessions.get(oldest);
      sessions.delete(oldest);
      void evicted?.then((client) => client.close()).catch(() => {});
    }
    return opened;
  }

  async function drop(session: string, client: BrowserMcpClient): Promise<void> {
    const current = sessions.get(session);
    if (current !== undefined && (await current.catch(() => null)) === client)
      sessions.delete(session);
    await client.close();
  }

  return {
    async run(session, commands, options) {
      let client: BrowserMcpClient;
      try {
        client = await clientFor(session, options.signal);
      } catch {
        throw new OwnBrowserStartFailed();
      }
      let answer: BrowserMcpAnswer;
      try {
        answer = await client.browser(repairOwnBrowserCommands(commands), options);
      } catch (error) {
        await drop(session, client);
        throw error;
      }
      return classifyOwnBrowserAnswer(answer);
    },
    async killAll() {
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(open.map((client) => client.then((c) => c.close())));
    },
  };
}
