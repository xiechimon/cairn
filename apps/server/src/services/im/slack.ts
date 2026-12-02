import { type Locale, redactPostText } from '@cairn/shared';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { liveImEnv } from './env.js';
import {
  abortWithTimeout,
  asSendError,
  classifyHttpSendError,
  ImSendError,
  scrubSecrets,
  sleepAbortable,
} from './errors.js';
import type {
  ImAdapter,
  ImCardMessageRef,
  ImConnectionHandlers,
  ImEnv,
  ImOutboundMessage,
  ImSocket,
} from './types.js';

const SLACK_API = 'https://slack.com/api';
const SECTION_TEXT_MAX_CHARS = 3000;
const MESSAGE_MAX_BLOCKS = 50;
const MESSAGE_MAX_BLOCK_CHARS = 12000;
const MESSAGE_MAX_FALLBACK_CHARS = 40_000;
const FILE_MAX_BYTES = 10 * 1024 * 1024;
const APP_TOKEN_PREFIX = 'xapp-';
const BOT_TOKEN_PREFIX = 'xoxb-';
const BUTTON_TEXT_MAX_CHARS = 75;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;
const HELLO_TIMEOUT_MS = 15_000;
const AUTH_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
]);
const FATAL_OPEN_ERRORS: readonly string[] = [
  'missing_scope',
  'not_allowed_token_type',
  'invalid_app_token',
];
const PERMANENT_ERRORS = new Set(['channel_not_found', 'is_archived', 'msg_too_long', 'no_text']);

interface SlackAuthTest {
  ok: boolean;
  url?: string;
  team?: string;
  user?: string;
  team_id?: string;
  user_id?: string;
  bot_id?: string;
}

interface SlackUserInfo {
  user?: {
    name?: string;
    real_name?: string;
    profile?: { display_name?: string; real_name?: string };
  };
}

interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
}

interface SlackEvent {
  type?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  files?: SlackFile[];
}

interface SlackAction {
  action_id?: string;
  type?: string;
  value?: string;
}

interface SlackFrame {
  envelope_id?: string;
  type?: string;
  reason?: string;
  payload?: {
    event?: SlackEvent;
    type?: string;
    user?: { id?: string };
    channel?: { id?: string };
    container?: { channel_id?: string; message_ts?: string };
    message?: { ts?: string; text?: string };
    actions?: SlackAction[];
  };
}

type SocketEnd =
  | { kind: 'closed'; reason: string; ready: boolean }
  | { kind: 'disconnect'; reason: string; ready: boolean }
  | { kind: 'fatal'; reason: string; ready: boolean };

class SlackApiError extends Error {
  readonly status: number;
  readonly error: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, message: string, error?: string, retryAfterMs?: number) {
    super(message);
    this.name = 'SlackApiError';
    this.status = status;
    this.error = error;
    this.retryAfterMs = retryAfterMs;
  }
}

async function slackApi<T>(
  env: ImEnv,
  token: string,
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = abortWithTimeout(REQUEST_TIMEOUT_MS, signal);
  let res: Response;
  const query = method === 'users.info';
  const params = new URLSearchParams(
    Object.entries(body).map(([key, value]) => [key, String(value)]),
  );
  const url = query ? `${SLACK_API}/${method}?${params.toString()}` : `${SLACK_API}/${method}`;
  try {
    res = await env.fetch(url, {
      method: query ? 'GET' : 'POST',
      headers: {
        ...(query ? {} : { 'content-type': 'application/json' }),
        authorization: `Bearer ${token}`,
      },
      body: query ? undefined : JSON.stringify(body),
      signal: timeout.signal,
    });
  } catch (err) {
    if (timeout.timedOut()) {
      throw new SlackApiError(0, `slack ${method}: request timed out`);
    }
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new SlackApiError(
      0,
      `slack ${method}: network error: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    timeout.clear();
  }
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after'));
    throw new SlackApiError(
      429,
      `slack ${method}: ratelimited`,
      'ratelimited',
      Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
    );
  }
  let data: { ok?: boolean; error?: string } & Record<string, unknown>;
  try {
    data = (await res.json()) as typeof data;
  } catch {
    throw new SlackApiError(res.status, `slack ${method}: HTTP ${res.status}`);
  }
  if (data.ok === true) return data as T;
  throw new SlackApiError(
    res.status,
    `slack ${method}: ${data.error ?? `HTTP ${res.status}`}`,
    data.error,
  );
}

function isAuthFailure(err: unknown): boolean {
  return (
    err instanceof SlackApiError &&
    ((err.error !== undefined && AUTH_ERRORS.has(err.error)) ||
      err.status === 401 ||
      err.status === 403)
  );
}

function isFatalOpenError(err: unknown): boolean {
  return (
    err instanceof SlackApiError && err.error !== undefined && FATAL_OPEN_ERRORS.includes(err.error)
  );
}

function toSendError(err: unknown, ...secrets: string[]): ImSendError {
  if (err instanceof SlackApiError) {
    return classifyHttpSendError({
      status: err.status,
      detail: scrubSecrets(err.message, ...secrets),
      retryAfterMs: err.retryAfterMs,
      authExpired: isAuthFailure(err),
      rateLimited: err.error === 'ratelimited',
      permanent: err.error !== undefined && PERMANENT_ERRORS.has(err.error),
    });
  }
  return asSendError(err);
}

function workspaceLabel(auth: SlackAuthTest): string {
  if (typeof auth.team === 'string' && auth.team !== '') return auth.team;
  if (typeof auth.url === 'string') {
    try {
      return new URL(auth.url).hostname.split('.')[0] ?? 'Slack workspace';
    } catch {
      return 'Slack workspace';
    }
  }
  return 'Slack workspace';
}

function displayName(info: SlackUserInfo): string | null {
  const profile = info.user?.profile;
  const name = profile?.display_name ?? info.user?.real_name ?? profile?.real_name;
  if (typeof name === 'string' && name !== '') return name;
  return typeof info.user?.name === 'string' && info.user.name !== '' ? info.user.name : null;
}

function buttonText(label: string): string {
  let text = '';
  let count = 0;
  for (const point of label) {
    text += point;
    if (++count === BUTTON_TEXT_MAX_CHARS) break;
  }
  return text;
}

function actionBlocks(buttons: ImOutboundMessage['buttons']): Record<string, unknown>[] {
  if (buttons === undefined || buttons.length === 0) return [];
  return buttons.map((row, rowIndex) => ({
    type: 'actions',
    elements: row.map((button, colIndex) => ({
      type: 'button',
      text: {
        type: 'plain_text',
        text: buttonText(button.label),
      },
      value: button.value,
      action_id: `cairn-${rowIndex}-${colIndex}`,
    })),
  }));
}

function escapeText(part: string): string {
  return part.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const FALLBACK_TEXT_MAX_CHARS = 4_000;

function* plainPieces(text: string, limit: number): Generator<string> {
  let piece = '';
  for (const { segment } of GRAPHEMES.segment(text)) {
    const units = segment.length <= limit ? [segment] : [...segment];
    for (const unit of units) {
      if (piece !== '' && piece.length + unit.length > limit) {
        yield piece;
        piece = '';
      }
      piece += unit;
    }
  }
  if (piece !== '') yield piece;
}

function plainSection(text: string): Record<string, unknown> {
  return { type: 'section', text: { type: 'plain_text', text } };
}

function fallbackText(text: string): string {
  let out = '';
  for (const { segment } of GRAPHEMES.segment(text)) {
    const escaped = escapeText(segment);
    if (out.length + escaped.length > FALLBACK_TEXT_MAX_CHARS) break;
    out += escaped;
  }
  return out;
}

const HTTP_DESTINATION = /^https?:\/\//i;
const LINK_NODE_TYPES = new Set(['link', 'image', 'definition']);

interface MarkdownNode {
  type: string;
  url?: unknown;
  children?: MarkdownNode[];
}

function markdownSafe(text: string): boolean {
  let root: MarkdownNode;
  try {
    root = fromMarkdown(text, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }) as unknown as MarkdownNode;
  } catch {
    return false;
  }
  const stack: MarkdownNode[] = [...(root.children ?? [])];
  while (stack.length > 0) {
    const node = stack.pop() as MarkdownNode;
    if (
      LINK_NODE_TYPES.has(node.type) &&
      (typeof node.url !== 'string' || !HTTP_DESTINATION.test(node.url))
    ) {
      return false;
    }
    if (node.children !== undefined) stack.push(...node.children);
  }
  return true;
}

export function slackCardBlocks({ text, buttons }: Pick<ImOutboundMessage, 'text' | 'buttons'>) {
  if (text.length > MESSAGE_MAX_FALLBACK_CHARS) return null;
  if (text.trim() === '') return null;
  if (escapeText(text).length > MESSAGE_MAX_FALLBACK_CHARS) return null;
  const actions = actionBlocks(buttons);
  const maxSections = MESSAGE_MAX_BLOCKS - actions.length;
  if (maxSections <= 0 || text.length > SECTION_TEXT_MAX_CHARS * maxSections) return null;
  const pieces = Array.from(plainPieces(text, SECTION_TEXT_MAX_CHARS));
  if (pieces.length > maxSections) return null;
  return [...pieces.map(plainSection), ...actions];
}

export function shortenedSlackCard({
  text,
  buttons,
}: Pick<ImOutboundMessage, 'text' | 'buttons'>): {
  text: string;
  blocks: Record<string, unknown>[];
} | null {
  const actions = actionBlocks(buttons);
  if (actions.length === 0 || actions.length >= MESSAGE_MAX_BLOCKS) return null;
  if (text.trim() === '') {
    const fallback = (buttons ?? [])
      .flat()
      .map((button) => button.label)
      .join(' / ')
      .slice(0, FALLBACK_TEXT_MAX_CHARS);
    return { text: fallback, blocks: actions };
  }
  const limit = SECTION_TEXT_MAX_CHARS - 1;
  const [first] = plainPieces(text, limit);
  const clipped = first === undefined ? '' : text.length > limit ? `${first}…` : first;
  return {
    text: clipped,
    blocks: [
      ...Array.from(plainPieces(clipped, SECTION_TEXT_MAX_CHARS)).map(plainSection),
      ...actions,
    ],
  };
}

export function createSlackAdapter(checkEnv: ImEnv = liveImEnv): ImAdapter {
  return {
    platform: 'slack',

    async check(fields) {
      const appToken = (fields.appToken ?? '').trim();
      if (!appToken.startsWith(APP_TOKEN_PREFIX)) {
        return { ok: false, reason: 'appToken does not look like a Slack app-level token' };
      }
      const botToken = (fields.botToken ?? '').trim();
      if (!botToken.startsWith(BOT_TOKEN_PREFIX)) {
        return { ok: false, reason: 'botToken does not look like a Slack bot token' };
      }
      try {
        const auth = await slackApi<SlackAuthTest>(checkEnv, botToken, 'auth.test', {});
        return { ok: true, accountLabel: workspaceLabel(auth) };
      } catch (err) {
        return {
          ok: false,
          reason: scrubSecrets(
            err instanceof Error ? err.message : String(err),
            appToken,
            botToken,
          ),
        };
      }
    },

    async connect(
      fields,
      handlers: ImConnectionHandlers,
      env: ImEnv,
      _ctx?: { connId: string; locale?: Locale },
    ) {
      const appToken = (fields.appToken ?? '').trim();
      const botToken = (fields.botToken ?? '').trim();
      if (appToken === '') throw new Error('slack connection missing appToken');
      if (botToken === '') throw new Error('slack connection missing botToken');
      let stopped = false;
      let readyOnce = false;
      let botUserId = '';
      let socket: ImSocket | null = null;
      const stopping = new AbortController();
      const nameLookups = new Map<string, Promise<string | null>>();

      const senderName = (user: string): Promise<string | null> => {
        const pending = nameLookups.get(user);
        if (pending !== undefined) return pending;
        const lookup = slackApi<SlackUserInfo>(
          env,
          botToken,
          'users.info',
          { user },
          stopping.signal,
        )
          .then((info) => displayName(info))
          .catch(() => null);
        nameLookups.set(user, lookup);
        return lookup;
      };

      const slackFile = async (file: SlackFile): Promise<string | null> => {
        const url = file.url_private_download;
        if (typeof url !== 'string' || url === '') return null;
        if (file.size !== undefined && file.size > FILE_MAX_BYTES) return null;
        let res: Response;
        try {
          res = await env.fetch(url, {
            headers: { authorization: `Bearer ${botToken}` },
            signal: stopping.signal,
          });
        } catch {
          return null;
        }
        if (!res.ok) return null;
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > FILE_MAX_BYTES) return null;
        return bytes.toString('base64');
      };

      const deliver = async (event: SlackEvent): Promise<void> => {
        if (event.type !== 'message' || event.channel_type !== 'im') return;
        if (event.user === undefined || event.bot_id !== undefined) return;
        if (event.subtype !== undefined && event.subtype !== 'file_share') return;
        const channel = event.channel ?? '';
        const ts = event.ts ?? '';
        const text = (event.text ?? '').trim();
        if (channel === '' || ts === '') return;
        if (event.user === botUserId) return;
        const rawFiles = event.files ?? [];
        const files =
          event.subtype === 'file_share' && rawFiles.length > 0
            ? await Promise.all(
                rawFiles.map(async (file, index) => ({
                  name: file.name ?? `slack-file-${index}`,
                  mimeType: file.mimetype ?? null,
                  dataBase64: await slackFile(file),
                })),
              )
            : [];
        if (text === '' && files.length === 0) return;
        const name = await senderName(event.user);
        if (stopped) return;
        handlers.onMessage({
          chat: { key: channel, kind: 'direct', title: null },
          sender: { id: event.user, name },
          text,
          images: [],
          files,
          messageId: ts,
          mentioned: false,
        });
      };

      const openSocket = (url: string) => {
        let helloSeen = false;
        let settled = false;
        let settle: (end: Omit<SocketEnd, 'ready'>) => void = () => {};
        let helloTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
          settle({ kind: 'closed', reason: 'hello timeout' });
        }, HELLO_TIMEOUT_MS);
        helloTimer.unref?.();
        const clearHelloTimer = () => {
          if (helloTimer !== null) {
            clearTimeout(helloTimer);
            helloTimer = null;
          }
        };
        const done = new Promise<SocketEnd>((resolve) => {
          settle = (end) => {
            if (settled) return;
            settled = true;
            clearHelloTimer();
            resolve({ ...end, ready: helloSeen });
          };
        });
        let sock: ImSocket | undefined;
        sock = env.connectSocket(url, {
          onMessage: (text) => {
            let frame: SlackFrame;
            try {
              frame = JSON.parse(text) as SlackFrame;
            } catch {
              return;
            }
            if (typeof frame.envelope_id === 'string' && frame.envelope_id !== '') {
              sock?.send(JSON.stringify({ envelope_id: frame.envelope_id }));
            }
            switch (frame.type) {
              case 'hello':
                helloSeen = true;
                readyOnce = true;
                clearHelloTimer();
                handlers.onStatus('ready');
                break;
              case 'events_api': {
                const event = frame.payload?.event;
                if (event !== undefined) void deliver(event).catch(() => undefined);
                break;
              }
              case 'interactive': {
                const payload = frame.payload;
                if (payload?.type !== 'block_actions') break;
                const userId = payload.user?.id;
                const channelId = payload.channel?.id ?? payload.container?.channel_id;
                const messageTs = payload.message?.ts ?? payload.container?.message_ts;
                const messageText = payload.message?.text;
                const envelope = frame.envelope_id ?? 'none';
                if (userId === undefined || channelId === undefined) break;
                if (userId === botUserId) break;
                const cardMessage =
                  typeof messageTs === 'string' && messageTs !== ''
                    ? {
                        chatKey: channelId,
                        messageRef: messageTs,
                        ...(typeof messageText === 'string' && messageText !== ''
                          ? { text: messageText }
                          : {}),
                      }
                    : undefined;
                for (const [index, action] of (payload.actions ?? []).entries()) {
                  if (typeof action.value !== 'string' || action.value === '') continue;
                  const chatKey = channelId;
                  handlers.onAction?.({
                    chat: { key: chatKey, kind: 'direct', title: null },
                    sender: { id: userId, name: null },
                    value: action.value,
                    messageId: `slack-ia:${envelope}:${action.action_id ?? index}`,
                    ...(cardMessage !== undefined ? { cardMessage } : {}),
                  });
                }
                break;
              }
              case 'disconnect':
                settle(
                  frame.reason === 'link_disabled'
                    ? { kind: 'fatal', reason: 'slack disabled socket mode for this app' }
                    : { kind: 'disconnect', reason: frame.reason ?? 'disconnect' },
                );
                break;
              default:
                break;
            }
          },
          onClose: (code, reason) => {
            settle({ kind: 'closed', reason: reason === '' ? `code ${code}` : reason });
          },
          onError: () => {
            settle({ kind: 'closed', reason: 'socket error' });
          },
        });
        return { sock, done };
      };

      const degraded = (reason: string, failures: number) =>
        handlers.onStatus(readyOnce || failures >= 2 ? 'degraded' : 'connecting', reason);

      const run = async () => {
        let failures = 0;
        while (!stopped) {
          let url: string;
          try {
            if (botUserId === '') {
              const auth = await slackApi<SlackAuthTest>(
                env,
                botToken,
                'auth.test',
                {},
                stopping.signal,
              );
              botUserId = auth.user_id ?? '';
            }
            const opened = await slackApi<{ url: string }>(
              env,
              appToken,
              'apps.connections.open',
              {},
              stopping.signal,
            );
            url = opened.url;
          } catch (err) {
            if (stopped || (err instanceof Error && err.name === 'AbortError')) return;
            if (isAuthFailure(err)) {
              handlers.onStatus(
                'expired',
                scrubSecrets(err instanceof Error ? err.message : String(err), appToken, botToken),
              );
              return;
            }
            if (isFatalOpenError(err)) {
              handlers.onStatus(
                'error',
                scrubSecrets(err instanceof Error ? err.message : String(err), appToken, botToken),
              );
              return;
            }
            failures += 1;
            degraded(
              scrubSecrets(err instanceof Error ? err.message : String(err), appToken, botToken),
              failures,
            );
            await sleepAbortable(
              env.sleep,
              Math.min(RECONNECT_BASE_MS * 2 ** (failures - 1), RECONNECT_MAX_MS),
              stopping.signal,
            );
            continue;
          }
          if (stopped) return;
          let session: ReturnType<typeof openSocket>;
          try {
            session = openSocket(url);
          } catch (err) {
            if (stopped) return;
            failures += 1;
            degraded(
              scrubSecrets(err instanceof Error ? err.message : String(err), appToken, botToken),
              failures,
            );
            await sleepAbortable(
              env.sleep,
              Math.min(RECONNECT_BASE_MS * 2 ** (failures - 1), RECONNECT_MAX_MS),
              stopping.signal,
            );
            continue;
          }
          socket = session.sock;
          const end = await session.done;
          socket = null;
          session.sock.close();
          if (stopped) return;
          if (end.kind === 'fatal') {
            handlers.onStatus('error', end.reason);
            return;
          }
          failures = end.ready ? 1 : failures + 1;
          degraded(`slack socket ${end.kind}: ${end.reason}`, failures);
          await sleepAbortable(
            env.sleep,
            Math.min(RECONNECT_BASE_MS * 2 ** (failures - 1), RECONNECT_MAX_MS),
            stopping.signal,
          );
        }
      };

      handlers.onStatus('connecting');
      const worker = run();

      const singleTextBody = (chatKey: string, text: string): Record<string, unknown> | null => {
        const escaped = escapeText(text);
        if (
          escaped.length <= MESSAGE_MAX_BLOCK_CHARS &&
          markdownSafe(text) &&
          markdownSafe(escaped)
        ) {
          return {
            channel: chatKey,
            text: fallbackText(text),
            parse: 'none',
            link_names: false,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [{ type: 'markdown', text: escaped }],
          };
        }
        const pieces = Array.from(plainPieces(text, SECTION_TEXT_MAX_CHARS));
        if (pieces.length > MESSAGE_MAX_BLOCKS) return null;
        return {
          channel: chatKey,
          text: fallbackText(pieces.join('')),
          parse: 'none',
          link_names: false,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
          blocks: pieces.map(plainSection),
        };
      };

      return {
        send: async (rawMsg: ImOutboundMessage): Promise<void> => {
          if (stopped) throw new ImSendError('permanent', 'slack connection is stopped');
          const msg: ImOutboundMessage = {
            ...rawMsg,
            text: redactPostText(rawMsg.text),
            ...(rawMsg.buttons === undefined
              ? {}
              : {
                  buttons: rawMsg.buttons.map((row) =>
                    row.map((btn) => ({ ...btn, label: redactPostText(btn.label) })),
                  ),
                }),
          };
          const post = async (body: Record<string, unknown>): Promise<void> => {
            try {
              await slackApi(env, botToken, 'chat.postMessage', body, stopping.signal);
            } catch (err) {
              throw toSendError(err, appToken, botToken);
            }
          };
          const postText = async (text: string): Promise<void> => {
            if (text.trim() === '') return;
            const single = singleTextBody(msg.chatKey, text);
            if (single !== null) {
              await post(single);
              return;
            }
            const pieces = Array.from(plainPieces(text, SECTION_TEXT_MAX_CHARS));
            for (let at = 0; at < pieces.length; at += MESSAGE_MAX_BLOCKS) {
              const group = pieces.slice(at, at + MESSAGE_MAX_BLOCKS);
              await post({
                channel: msg.chatKey,
                text: fallbackText(group.join('')),
                parse: 'none',
                link_names: false,
                mrkdwn: false,
                unfurl_links: false,
                unfurl_media: false,
                blocks: group.map(plainSection),
              });
            }
          };
          const carded = msg.buttons !== undefined && msg.buttons.length > 0;
          if (carded) {
            const blocks = slackCardBlocks(msg);
            if (blocks !== null) {
              await post({
                channel: msg.chatKey,
                text: escapeText(msg.text),
                unfurl_links: false,
                unfurl_media: false,
                mrkdwn: false,
                parse: 'none',
                blocks,
              });
              return;
            }
            await postText(msg.text);
            const shortened = shortenedSlackCard(msg);
            if (shortened !== null) {
              await post({
                channel: msg.chatKey,
                text: escapeText(shortened.text),
                parse: 'none',
                link_names: false,
                mrkdwn: false,
                unfurl_links: false,
                unfurl_media: false,
                blocks: shortened.blocks,
              });
            }
            return;
          }
          await postText(msg.text);
        },
        react: async (
          chatKey: string,
          messageRef: string,
          emoji: string,
          action: 'add' | 'remove',
        ): Promise<void> => {
          if (stopped || messageRef === '') return;
          try {
            await slackApi(
              env,
              botToken,
              action === 'add' ? 'reactions.add' : 'reactions.remove',
              { channel: chatKey, timestamp: messageRef, name: emoji },
              stopping.signal,
            );
          } catch {}
        },
        postStatus: async (chatKey: string, rawText: string): Promise<ImCardMessageRef | null> => {
          const text = redactPostText(rawText);
          if (stopped || text.trim() === '') return null;
          try {
            const res = await slackApi<{ ts?: string }>(
              env,
              botToken,
              'chat.postMessage',
              {
                channel: chatKey,
                text,
                parse: 'none',
                link_names: false,
                mrkdwn: false,
                unfurl_links: false,
                unfurl_media: false,
              },
              stopping.signal,
            );
            return typeof res.ts === 'string' && res.ts !== ''
              ? { chatKey, messageRef: res.ts, text }
              : null;
          } catch {
            return null;
          }
        },
        replaceStatus: async (ref: ImCardMessageRef, msg: ImOutboundMessage): Promise<boolean> => {
          if (stopped || (msg.buttons !== undefined && msg.buttons.length > 0)) return false;
          const body = singleTextBody(ref.chatKey, redactPostText(msg.text));
          if (body === null) return false;
          try {
            await slackApi(
              env,
              botToken,
              'chat.update',
              { ...body, ts: ref.messageRef },
              stopping.signal,
            );
            return true;
          } catch {
            return false;
          }
        },
        clearStatus: async (ref: ImCardMessageRef): Promise<void> => {
          if (stopped) return;
          try {
            await slackApi(
              env,
              botToken,
              'chat.delete',
              { channel: ref.chatKey, ts: ref.messageRef },
              stopping.signal,
            );
          } catch {}
        },
        settleCard: async (ref: ImCardMessageRef, rawSummary: string): Promise<void> => {
          if (stopped) return;
          const summary = redactPostText(rawSummary);
          const baseText = redactPostText(ref.text?.trim() ?? '');
          const sections =
            baseText === ''
              ? []
              : Array.from(plainPieces(baseText, SECTION_TEXT_MAX_CHARS))
                  .slice(0, MESSAGE_MAX_BLOCKS - 1)
                  .map(plainSection);
          const blocks = [
            ...sections,
            { type: 'context', elements: [{ type: 'plain_text', text: summary }] },
          ];
          const text = baseText === '' ? summary : `${baseText}\n\n${summary}`;
          try {
            await slackApi(
              env,
              botToken,
              'chat.update',
              {
                channel: ref.chatKey,
                ts: ref.messageRef,
                text: fallbackText(text),
                blocks,
              },
              stopping.signal,
            );
          } catch {}
        },
        stop: async (): Promise<void> => {
          if (stopped) return;
          stopped = true;
          stopping.abort();
          socket?.close();
          socket = null;
          await worker.catch(() => undefined);
        },
      };
    },
  };
}
