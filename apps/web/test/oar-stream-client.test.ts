import type { StreamRecord } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamSourceSink, StreamTransport } from '../src/api/sse-connection.js';
import {
  oarSessionEventsTarget,
  resolveOarSessionEventsTarget,
  subscribeOarWorkerStream,
} from '../src/oar/stream-client.js';

const ticketFetch = vi.hoisted(() => vi.fn());
vi.mock('../src/api/auth.js', () => ({ fetchWithSession: ticketFetch }));

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readyState: number = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }

  fireOpen(): void {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.();
  }

  push(payload: unknown, frameId: number): void {
    this.onmessage?.({ data: JSON.stringify(payload), lastEventId: String(frameId) });
  }

  drop(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
}

function record(globalSeq: number, sessionId = 'session-1'): StreamRecord {
  return {
    sessionId,
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind: 'assistant',
    payload: { text: `record ${globalSeq}` },
  };
}

interface FakeSource {
  url: string;
  sink: StreamSourceSink;
  readyState: number;
  closed: boolean;
}

function fakeTransport(): { sources: FakeSource[]; transport: StreamTransport } {
  const sources: FakeSource[] = [];
  const transport: StreamTransport = (url, sink) => {
    const source: FakeSource = { url, sink, readyState: 0, closed: false };
    sources.push(source);
    return {
      get readyState() {
        return source.readyState;
      },
      close: () => {
        source.closed = true;
        source.readyState = 2;
      },
    };
  };
  return { sources, transport };
}

function open(source: FakeSource): void {
  source.readyState = 1;
  source.sink.open();
}

function push(source: FakeSource, frame: unknown, lastEventId = ''): void {
  source.sink.message(JSON.stringify(frame), lastEventId);
}

const settled = async (): Promise<void> => {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
};

beforeEach(() => {
  ticketFetch.mockReset();
  FakeEventSource.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OAR worker stream subscription', () => {
  it('builds the default events path with an encoded session id and afterSeq cursor', () => {
    expect(oarSessionEventsTarget({ sessionId: 'session/1?', afterSeq: 42 })).toBe(
      '/api/oar/sessions/session%2F1%3F/events?afterSeq=42',
    );
  });

  it('resolves the default target through an owner stream ticket without switching to websocket', async () => {
    ticketFetch.mockResolvedValueOnce(
      Response.json({ ticket: 'ticket 1', transport: 'websocket' }),
    );

    const target = await resolveOarSessionEventsTarget({ sessionId: 'session/1?', afterSeq: 42 });

    expect(ticketFetch).toHaveBeenCalledWith(
      '/api/auth/stream-ticket',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(target).toBe(
      '/api/oar/sessions/session%2F1%3F/events?afterSeq=42&ticket=ticket%201',
    );
  });

  it('mints a fresh owner ticket on reconnect and keeps the HTTP SSE transport', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    ticketFetch
      .mockResolvedValueOnce(Response.json({ ticket: 'ticket-1', transport: 'websocket' }))
      .mockResolvedValueOnce(Response.json({ ticket: 'ticket-2', transport: 'websocket' }));

    const subscription = subscribeOarWorkerStream({
      sessionId: 'session-1',
      onRecords: () => {},
    });
    await settled();
    const first = FakeEventSource.instances[0];
    if (first === undefined) throw new Error('expected an EventSource connection');
    expect(first.url).toBe('/api/oar/sessions/session-1/events?afterSeq=0&ticket=ticket-1');

    first.fireOpen();
    first.push({ type: 'records', sessionId: 'session-1', records: [record(1)] }, 1);
    first.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    await settled();

    const second = FakeEventSource.instances[1];
    if (second === undefined) throw new Error('expected an EventSource reconnection');
    expect(ticketFetch).toHaveBeenCalledTimes(2);
    expect(second.url).toBe('/api/oar/sessions/session-1/events?afterSeq=1&ticket=ticket-2');
    subscription.dispose();
  });

  it('uses the injected StreamTarget resolver seam and closes idempotently', async () => {
    const { sources, transport } = fakeTransport();
    const resolveTarget = vi.fn(async ({ afterSeq }: { afterSeq: number }) => ({
      url: `/ticketed-stream?afterSeq=${afterSeq}`,
      transport,
    }));
    const subscription = subscribeOarWorkerStream({
      sessionId: 'session-1',
      resolveTarget,
      onRecords: () => {},
    });
    await settled();

    expect(resolveTarget).toHaveBeenCalledWith({ sessionId: 'session-1', afterSeq: 0 });
    expect(sources[0]?.url).toBe('/ticketed-stream?afterSeq=0');

    subscription.close();
    subscription.dispose();
    expect(sources[0]?.closed).toBe(true);
  });

  it('parses record frames, sorts and dedupes each batch, and drops overlap across batches', async () => {
    const { sources, transport } = fakeTransport();
    const batches: number[][] = [];
    const subscription = subscribeOarWorkerStream({
      sessionId: 'session-1',
      resolveTarget: async () => ({ url: '/stream', transport }),
      onRecords: (records) => batches.push(records.map((row) => row.globalSeq)),
    });
    await settled();
    const source = sources[0];
    if (source === undefined) throw new Error('expected a fake stream source');
    open(source);

    push(
      source,
      {
        type: 'records',
        sessionId: 'session-1',
        records: [record(3), record(1), record(2), record(2)],
      },
      '3',
    );
    push(
      source,
      { type: 'records', sessionId: 'session-1', records: [record(2), record(4)] },
      '4',
    );

    expect(batches).toEqual([
      [1, 2, 3],
      [4],
    ]);
    expect(subscription.afterSeq).toBe(4);
    subscription.dispose();
  });

  it('ignores malformed frames and frames for another session', async () => {
    const { sources, transport } = fakeTransport();
    const onRecords = vi.fn();
    const subscription = subscribeOarWorkerStream({
      sessionId: 'session-1',
      resolveTarget: async () => ({ url: '/stream', transport }),
      onRecords,
    });
    await settled();
    const source = sources[0];
    if (source === undefined) throw new Error('expected a fake stream source');
    open(source);

    source.sink.message('{not json', '');
    push(source, { type: 'records', sessionId: 'session-1', records: [] });
    push(source, { type: 'records', sessionId: 'session-1', records: 'bad' });
    push(source, { type: 'unknown', sessionId: 'session-1' });
    push(source, { type: 'records', sessionId: 'session-2', records: [record(1, 'session-2')] });

    expect(onRecords).not.toHaveBeenCalled();
    expect(subscription.afterSeq).toBe(0);
    subscription.dispose();
  });

  it('passes typed checkpoint and gap frames to their narrow callbacks', async () => {
    const { sources, transport } = fakeTransport();
    const checkpoints: unknown[] = [];
    const gaps: Array<{ afterSeq: number; expectedSeq: number }> = [];
    const subscription = subscribeOarWorkerStream({
      sessionId: 'session-1',
      resolveTarget: async () => ({ url: '/stream', transport }),
      onRecords: () => {},
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint.state),
      onGap: (gap) => gaps.push(gap),
    });
    await settled();
    const source = sources[0];
    if (source === undefined) throw new Error('expected a fake stream source');
    open(source);

    push(source, {
      type: 'checkpoint',
      sessionId: 'session-1',
      checkpoint: {
        sessionId: 'session-1',
        globalSeq: 7,
        viewKind: 'worker',
        state: { folded: true },
        createdAt: 70,
      },
    });
    push(source, { type: 'gap', sessionId: 'session-1', afterSeq: 7, expectedSeq: 9 });

    expect(checkpoints).toEqual([{ folded: true }]);
    expect(gaps).toEqual([{ afterSeq: 7, expectedSeq: 9 }]);
    subscription.dispose();
  });

  it('reconnects through the shared transport machinery from the latest committed globalSeq', async () => {
    vi.useFakeTimers();
    const { sources, transport } = fakeTransport();
    const resolveTarget = vi.fn(
      async ({ afterSeq }: { sessionId: string; afterSeq: number }) => ({
        url: `/stream?afterSeq=${afterSeq}`,
        transport,
      }),
    );
    const subscription = subscribeOarWorkerStream({
      sessionId: 'session-1',
      resolveTarget,
      onRecords: () => {},
    });
    await settled();
    const first = sources[0];
    if (first === undefined) throw new Error('expected a fake stream source');
    open(first);
    push(first, { type: 'records', sessionId: 'session-1', records: [record(1)] }, '1');

    first.readyState = 2;
    first.sink.error();
    await vi.advanceTimersByTimeAsync(1_000);
    await settled();

    expect(resolveTarget).toHaveBeenLastCalledWith({ sessionId: 'session-1', afterSeq: 1 });
    expect(sources).toHaveLength(2);
    expect(first.closed).toBe(true);

    subscription.dispose();
    expect(sources[1]?.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await settled();
    expect(sources).toHaveLength(2);
  });
});
