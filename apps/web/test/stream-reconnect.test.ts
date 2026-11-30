import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConnectionStore } from '../src/api/connection-state.js';
import {
  SSE_ALIVE_MS,
  SSE_RESOLVE_TIMEOUT_MS,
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
  url: string;
  sink: StreamSourceSink;
  readyState: number;
  closed: boolean;
}

function fakeTransport(): { sources: FakeSource[]; transport: StreamTransport } {
  const sources: FakeSource[] = [];
  const transport: StreamTransport = (url, sink) => {
    const record: FakeSource = { url, sink, readyState: 0, closed: false };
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

function openGreeting(source: FakeSource): void {
  source.readyState = 1;
  source.sink.open();
  source.sink.message(JSON.stringify({ type: 'hello', connectionId: 'c-1' }), '1');
}

function fakeWindow() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener: (type: string, fn: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
    fire(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('retry cadence after a dropped stream', () => {
  it('dials every couple of seconds instead of backing off towards half a minute', async () => {
    const attempts: number[] = [];
    const start = Date.now();
    const dispose = connect(
      () => {
        attempts.push(Date.now() - start);
        return Promise.reject(new Error('server is restarting'));
      },
      () => {},
      guards,
    );
    for (let second = 0; second < 24; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    dispose();

    expect(attempts.length).toBeGreaterThanOrEqual(10);
    const gaps = attempts.slice(1).map((at, index) => at - (attempts[index] ?? 0));
    expect(Math.max(...gaps)).toBeLessThanOrEqual(2_500);
  });

  it('a device that reports no network backs off for real instead of polling', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const attempts: number[] = [];
    const start = Date.now();
    const dispose = connect(
      () => {
        attempts.push(Date.now() - start);
        return Promise.reject(new Error('offline'));
      },
      () => {},
      guards,
    );
    for (let second = 0; second < 90; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    dispose();

    const gaps = attempts.slice(1).map((at, index) => at - (attempts[index] ?? 0));
    expect(Math.max(...gaps)).toBeGreaterThanOrEqual(16_000);
    expect(attempts.length).toBeLessThan(12);
  });
  it('retries when the ticket request never answers, instead of waiting for its own timeout', async () => {
    let attempts = 0;
    const dispose = connect(
      () => {
        attempts += 1;
        return new Promise<string>(() => {});
      },
      () => {},
      guards,
    );
    await settled();
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(SSE_RESOLVE_TIMEOUT_MS - 100);
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(1_100);
    expect(attempts).toBe(2);
    dispose();
  });
});

describe('wake hints', () => {
  it('a hint replaces a stream that has been silent longer than one heartbeat', async () => {
    const { sources, transport } = fakeTransport();
    const hints: { wake?: (forced: boolean) => void } = {};
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
      {
        onWakeHint: (listener) => {
          hints.wake = listener;
          return () => {
            hints.wake = undefined;
          };
        },
      },
    );
    await settled();
    const first = sources[0] as FakeSource;
    openGreeting(first);
    await vi.advanceTimersByTimeAsync(SSE_ALIVE_MS + 1_000);
    expect(sources).toHaveLength(1);

    hints.wake?.(false);
    await settled();

    expect(sources).toHaveLength(2);
    expect(first.closed).toBe(true);
    dispose();
  });

  it('a device that reports no network replaces its stream at once', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const { sources, transport } = fakeTransport();
    const hints: { wake?: (forced: boolean) => void } = {};
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
      {
        onWakeHint: (listener) => {
          hints.wake = listener;
          return () => {
            hints.wake = undefined;
          };
        },
      },
    );
    await settled();
    const first = sources[0] as FakeSource;
    openGreeting(first);

    hints.wake?.(false);
    await settled();

    expect(first.closed).toBe(true);
    expect(sources.length).toBeGreaterThanOrEqual(2);
    dispose();
  });

  it('a hint leaves a stream that is still carrying frames alone', async () => {
    const { sources, transport } = fakeTransport();
    const hints: { wake?: (forced: boolean) => void } = {};
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
      {
        onWakeHint: (listener) => {
          hints.wake = listener;
          return () => {
            hints.wake = undefined;
          };
        },
      },
    );
    await settled();
    const first = sources[0] as FakeSource;
    openGreeting(first);

    for (let beat = 0; beat < 3; beat += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      first.sink.message(JSON.stringify({ type: 'ping' }), String(beat + 2));
    }
    hints.wake?.(false);
    await settled();

    expect(sources).toHaveLength(1);
    dispose();
  });

  it('a hint dials immediately while a retry is still pending', async () => {
    const attempts: number[] = [];
    const hints: { wake?: (forced: boolean) => void } = {};
    const dispose = connect(
      () => {
        attempts.push(attempts.length);
        return Promise.reject(new Error('server is restarting'));
      },
      () => {},
      guards,
      {
        onWakeHint: (listener) => {
          hints.wake = listener;
          return () => {
            hints.wake = undefined;
          };
        },
      },
    );
    await settled();
    expect(attempts).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200);
    hints.wake?.(false);
    await settled();

    expect(attempts).toHaveLength(2);
    dispose();
  });

  it('a forced hint replaces even a healthy stream, for the manual retry button', async () => {
    const { sources, transport } = fakeTransport();
    const hints: { wake?: (forced: boolean) => void } = {};
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      guards,
      {
        onWakeHint: (listener) => {
          hints.wake = listener;
          return () => {
            hints.wake = undefined;
          };
        },
      },
    );
    await settled();
    openGreeting(sources[0] as FakeSource);

    hints.wake?.(true);
    await settled();

    expect(sources).toHaveLength(2);
    dispose();
  });

  it('never polls faster than the cadence when the ticket keeps refusing', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const attempts: number[] = [];
    const dispose = connect(
      () => {
        attempts.push(attempts.length);
        return Promise.reject(new Error('401'));
      },
      () => {},
      guards,
    );
    for (let second = 0; second < 10; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    dispose();

    expect(attempts.length).toBeLessThanOrEqual(6);
  });
});

describe('the outage banner waits for a real failure', () => {
  it('stays hidden past three seconds while no dial has failed yet', () => {
    vi.useFakeTimers();
    const store = createConnectionStore(undefined);
    const stream = store.attach();
    stream.setConnected(false);

    vi.advanceTimersByTime(3_500);
    expect(store.getOutagePhase()).toBe('grace');

    stream.noteFailedAttempt();
    expect(store.getOutagePhase()).toBe('reconnecting');
    stream.setConnected(true);
    expect(store.getOutagePhase()).toBe('connected');
  });

  it('shows nothing at all through a restart that reconnects inside three seconds', () => {
    vi.useFakeTimers();
    const store = createConnectionStore(undefined);
    const stream = store.attach();
    stream.setConnected(false);
    vi.advanceTimersByTime(500);
    stream.noteFailedAttempt();
    vi.advanceTimersByTime(2_400);

    expect(store.getOutagePhase()).toBe('grace');

    stream.setConnected(true);
    expect(store.getOutagePhase()).toBe('connected');
  });

  it('still reaches long-outage after a minute of real downtime', () => {
    vi.useFakeTimers();
    const store = createConnectionStore(undefined);
    const stream = store.attach();
    stream.setConnected(false);
    stream.noteFailedAttempt();
    vi.advanceTimersByTime(60_000);
    expect(store.getOutagePhase()).toBe('long-outage');
  });
});

describe('a restart the server announces is not an outage', () => {
  it('a 1012 close keeps the banner hidden and dials again inside half a second', async () => {
    const { sources, transport } = fakeTransport();
    const planned = vi.fn();
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      { ...guards, onPlannedRestart: planned },
    );
    await settled();
    const first = sources[0] as FakeSource;
    openGreeting(first);

    first.readyState = 2;
    first.sink.error(1012);
    expect(planned).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(499);
    expect(sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sources).toHaveLength(2);
    dispose();
  });

  it('an abrupt close is still treated as a failure', async () => {
    const { sources, transport } = fakeTransport();
    const planned = vi.fn();
    const failed = vi.fn();
    const dispose = connect(
      async () => ({ url: URL, transport }),
      (_event, attachment) => attachment.establish(),
      { ...guards, onPlannedRestart: planned, onAttemptFailed: failed },
    );
    await settled();
    const first = sources[0] as FakeSource;
    openGreeting(first);

    first.readyState = 2;
    first.sink.error(1006);

    expect(planned).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    dispose();
  });

  it('the store keeps a planned restart silent past three seconds and shows a real outage', () => {
    const store = createConnectionStore(undefined);
    const stream = store.attach();
    stream.setConnected(false);
    stream.markPlannedRestart();
    stream.noteFailedAttempt();
    vi.advanceTimersByTime(4_000);
    expect(store.getOutagePhase()).toBe('grace');

    stream.setConnected(true);
    stream.setConnected(false);
    stream.noteFailedAttempt();
    vi.advanceTimersByTime(3_100);
    expect(store.getOutagePhase()).toBe('reconnecting');
  });
});

describe('the connection store hands wake signals to the stream', () => {
  it('tells every stream on online, offline, focus, pageshow and visibilitychange', () => {
    const win = fakeWindow();
    const doc = fakeWindow();
    const store = createConnectionStore(
      win as unknown as Parameters<typeof createConnectionStore>[0],
      doc as unknown as Parameters<typeof createConnectionStore>[0],
    );
    const seen: boolean[] = [];
    store.onWakeHint((forced) => seen.push(forced));

    for (const type of ['online', 'offline', 'focus', 'pageshow']) win.fire(type);
    doc.fire('visibilitychange');

    expect(seen).toEqual([false, false, false, false, false]);
    expect(win.count('visibilitychange')).toBe(0);
  });

  it('the manual retry button asks for a forced dial and hands it to the stream', () => {
    const win = fakeWindow();
    const store = createConnectionStore(
      win as unknown as Parameters<typeof createConnectionStore>[0],
    );
    const seen: boolean[] = [];
    store.onWakeHint((forced) => seen.push(forced));

    store.retryNow();

    expect(seen).toEqual([true]);
  });

  it('stops listening once no stream is attached', () => {
    const win = fakeWindow();
    const doc = fakeWindow();
    const store = createConnectionStore(
      win as unknown as Parameters<typeof createConnectionStore>[0],
      doc as unknown as Parameters<typeof createConnectionStore>[0],
    );
    const stop = store.onWakeHint(() => {});
    expect(win.count('focus')).toBe(1);
    expect(doc.count('visibilitychange')).toBe(1);

    stop();

    expect(win.count('focus')).toBe(0);
    expect(doc.count('visibilitychange')).toBe(0);
  });
});
