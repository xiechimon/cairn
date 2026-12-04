import { TEAM_STREAM_PING_INTERVAL_MS } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MachineClient } from '../src/machine-client.js';

afterEach(() => {
  vi.useRealTimers();
});

function heldStream() {
  const encoder = new TextEncoder();
  let push: (chunk: string) => void = () => {};
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (chunk) => controller.enqueue(encoder.encode(chunk));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
          once: true,
        });
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
  return {
    client: new MachineClient({ serverUrl: 'http://server', fetchImpl }),
    send: (chunk: string) => push(chunk),
  };
}

function watch(stream: Promise<void>) {
  const outcome: { settled: boolean; error: unknown } = { settled: false, error: undefined };
  stream.then(
    () => {
      outcome.settled = true;
    },
    (error: unknown) => {
      outcome.settled = true;
      outcome.error = error;
    },
  );
  return outcome;
}

describe('the runner notices an event stream that stays open but carries nothing', () => {
  test('a stream silent for three server pings is dropped, so the runner reconnects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const held = heldStream();
    const outcome = watch(held.client.stream(new AbortController().signal, () => {}));
    await vi.advanceTimersByTimeAsync(0);
    held.send(`data: ${JSON.stringify({ type: 'hello', connectionId: 'c1' })}\n\n`);
    await vi.advanceTimersByTimeAsync(3 * TEAM_STREAM_PING_INTERVAL_MS - 1_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome.settled).toBe(true);
    expect(String(outcome.error)).toContain('silent');
  });

  test('a stream that keeps receiving the server’s pings stays open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const held = heldStream();
    const controller = new AbortController();
    const outcome = watch(held.client.stream(controller.signal, () => {}));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 12; i += 1) {
      held.send(': ping\n\n');
      await vi.advanceTimersByTimeAsync(TEAM_STREAM_PING_INTERVAL_MS);
    }
    expect(outcome.settled).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.settled).toBe(true);
  });
});
