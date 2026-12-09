import type { ConversationMessagesResponse } from '@cairn/shared';
import { type InfiniteData, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { cacheMessage } from '../src/api/message-cache.js';
import { startConversationStream, startTeamStream } from '../src/api/sse.js';
import { FakeEventSource } from './tab-stream-harness.js';

const message = { id: 'confirmed', role: 'user', content: 'A confirmed message', createdAt: 3 };
const key = ['messages', 'build-1', 'pages'];
const clients: QueryClient[] = [];

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(qc);
  return { qc };
}

function newest(qc: QueryClient) {
  return qc.getQueryData<InfiniteData<ConversationMessagesResponse>>(key)?.pages[0];
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
  for (const qc of clients.splice(0)) qc.clear();
});

it('does not duplicate a replayed message already loaded on an older page', () => {
  const { qc } = setup();
  cacheMessage(qc, 'build-1', message);
  const page = newest(qc) as ConversationMessagesResponse;
  qc.setQueryData(key, { pages: [{ ...page, messages: [], nextCursor: 'older' }, page], pageParams: [null, 'older'] });
  cacheMessage(qc, 'build-1', message);
  expect(qc.getQueryData<InfiniteData<ConversationMessagesResponse>>(key)?.pages.flatMap((row) => row.messages)).toEqual([message]);
});

it('caches an incoming assistant message into a loaded conversation before GET resolves, deduplicates replays, and leaves unloaded ones alone', async () => {
  const { qc } = setup();
  const chiefKey = ['messages', 'chief-1', 'pages'];
  const userRow = { id: 'u-1', role: 'user', content: '检查构建状态', createdAt: 1 };
  const replyRow = { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: '构建已通过。' }], createdAt: 2 };
  qc.setQueryData(chiefKey, {
    pages: [{ messages: [userRow], chips: null, historyEpoch: 0, activeRun: null, nextCursor: null }],
    pageParams: [null],
  });

  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (String(path).startsWith('/api/streams/')) {
      const { revision } = JSON.parse(String(init?.body)) as { revision?: number };
      return revision === undefined ? new Response(null, { status: 204 }) : Response.json({ revision });
    }
    return new Response(null, { status: 200 });
  });
  const pendingRead = new QueryObserver(qc, {
    queryKey: chiefKey,
    queryFn: () => new Promise(() => {}),
    staleTime: Infinity,
  });
  const stopObserver = pendingRead.subscribe(() => {});
  const stopTeam = startTeamStream('team-1', qc);
  const stopConv = startConversationStream('chief-1', qc, {});
  try {
    const stream = FakeEventSource.instances.at(-1);
    if (stream === undefined) throw new Error('missing EventSource');
    stream.fireOpen();
    stream.push({ type: 'hello', connectionId: 'conn-1', followRevision: true });
    await Promise.resolve();
    stream.push({ type: 'conversation', conversationId: 'chief-1', event: { type: 'message', message: replyRow } });

    const cached = qc.getQueryData<InfiniteData<ConversationMessagesResponse>>(chiefKey)?.pages[0]?.messages;
    expect(cached).toEqual([userRow, replyRow]);

    cacheMessage(qc, 'chief-1', replyRow);
    const deduped = qc.getQueryData<InfiniteData<ConversationMessagesResponse>>(chiefKey)?.pages[0]?.messages;
    expect(deduped).toEqual([userRow, replyRow]);

    cacheMessage(qc, 'chief-cold', { ...replyRow, id: 'a-cold' });
    expect(qc.getQueryData(['messages', 'chief-cold', 'pages'])).toBeUndefined();
  } finally {
    stopConv();
    stopTeam();
    stopObserver();
  }
});
