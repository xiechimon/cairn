import { afterEach, expect, test, vi } from 'vitest';
import { connect, type StreamTarget } from '../src/api/sse-connection.js';

afterEach(() => {
  vi.useRealTimers();
});

test('a stream ticket slower than five seconds is not treated as a disconnect', async () => {
  vi.useFakeTimers();
  let resolvePath!: (target: StreamTarget) => void;
  const changes: boolean[] = [];
  const stop = connect(
    () =>
      new Promise<StreamTarget>((resolve) => {
        resolvePath = resolve;
      }),
    () => {},
    { inFlight: () => false, reconcile: () => {} },
    { onConnectionChange: (connected) => changes.push(connected) },
  );

  await vi.advanceTimersByTimeAsync(6_000);
  expect(changes).not.toContain(false);

  resolvePath({
    url: '/api/teams/t1/stream',
    transport: (_url, sink) => {
      queueMicrotask(() => sink.open());
      return { readyState: 1, close: () => {} };
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(changes.at(-1)).toBe(true);
  stop();
});
