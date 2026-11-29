import { TEAM_STREAM_PING_INTERVAL_MS } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type StreamGuards,
  type StreamSourceSink,
  type StreamTransport,
  connect,
} from '../src/api/sse-connection.js';

const URL = '/api/teams/team-1/stream';

const guards: StreamGuards = { inFlight: () => false, reconcile: () => {} };

const settled = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

interface FakeSource {
  sink: StreamSourceSink;
  readyState: number;
  closed: boolean;
}

function fakeTransport(): { sources: FakeSource[]; transport: StreamTransport } {
  const sources: FakeSource[] = [];
  const transport: StreamTransport = (url, sink) => {
    void url;
    const record: FakeSource = { sink, readyState: 0, closed: false };
    sources.push(record);
    return {
      get readyState() {
        return record.readyState;
      },
      close: () => {
        record.closed = true;
        record.readyState = 2;
      },
    };
  };
  return { sources, transport };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('heartbeat against a busy host', () => {
  it('waits out one whole heartbeat before it calls a stream dead', () => {
    expect(TEAM_STREAM_PING_INTERVAL_MS).toBeLessThanOrEqual(20_000);
    expect(TEAM_STREAM_PING_INTERVAL_MS * 2).toBeLessThanOrEqual(20_000);
  });

  it('survives a ping that arrives five seconds late', async () => {
    const { sources, transport } = fakeTransport();
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
    );
    await settled();
    const first = sources[0] as FakeSource;
    first.readyState = 1;
    first.sink.open();
    first.sink.message(JSON.stringify({ type: 'hello' }), '1');

    const late = TEAM_STREAM_PING_INTERVAL_MS + 5_000;
    await vi.advanceTimersByTimeAsync(late);
    first.sink.message(JSON.stringify({ type: 'ping' }), '2');
    await settled();

    expect(sources).toHaveLength(1);
    expect(first.closed).toBe(false);
    dispose();
  });

  it('replaces a stream once two heartbeats are missing', async () => {
    const { sources, transport } = fakeTransport();
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
    );
    await settled();
    const first = sources[0] as FakeSource;
    first.readyState = 1;
    first.sink.open();
    first.sink.message(JSON.stringify({ type: 'hello' }), '1');

    await vi.advanceTimersByTimeAsync(30_000);
    await settled();

    expect(first.closed).toBe(true);
    expect(sources).toHaveLength(2);
    dispose();
  });
});
