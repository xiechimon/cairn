import { STREAM_TIMEOUTS_MS } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  resolveStreamTimeouts,
  STREAM_FIRST_EVENT_ENV,
  STREAM_IDLE_ENV,
  type StreamTimeoutArm,
  StreamWatchdog,
} from '../src/stream-watchdog.js';

const timeouts = { first: 100, idle: 200, body: 1000 };

function watch() {
  const trips: StreamTimeoutArm[] = [];
  const watchdog = new StreamWatchdog({ timeouts, onTrip: (arm) => trips.push(arm) });
  return { watchdog, trips };
}

describe('StreamWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('a pass with no event trips the first-event arm', () => {
    const { watchdog, trips } = watch();
    watchdog.startPass();
    vi.advanceTimersByTime(100);
    expect(trips).toEqual(['first']);
    expect(watchdog.trippedArm).toBe('first');
    expect(watchdog.message()).toBe('stream timeout (arm=first, first=100ms)');
  });

  test('silence after an event trips the idle arm', () => {
    const { watchdog, trips } = watch();
    watchdog.startPass();
    vi.advanceTimersByTime(50);
    watchdog.noteEvent();
    vi.advanceTimersByTime(199);
    expect(trips).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(trips).toEqual(['idle']);
  });

  test('a running tool call holds the idle and body arms until it ends', () => {
    const { watchdog, trips } = watch();
    watchdog.startPass();
    watchdog.noteToolCall('call-1', true);
    watchdog.noteEvent();
    vi.advanceTimersByTime(10_000);
    expect(trips).toEqual([]);
    watchdog.noteToolCall('call-1', false);
    watchdog.noteEvent();
    vi.advanceTimersByTime(200);
    expect(trips).toEqual(['idle']);
    watchdog.stop();
  });

  test('a turn that keeps streaming for hours is never cut off by its length', () => {
    const { watchdog, trips } = watch();
    watchdog.startPass();
    for (let elapsed = 0; elapsed < 3 * 3_600_000; elapsed += 50) {
      vi.advanceTimersByTime(50);
      watchdog.noteEvent();
    }
    expect(trips).toEqual([]);
    watchdog.stop();
  });

  test('a cleared trip reports nothing', () => {
    const { watchdog, trips } = watch();
    watchdog.startPass();
    vi.advanceTimersByTime(100);
    expect(trips).toEqual(['first']);
    watchdog.clearTrip();
    expect(watchdog.trippedArm).toBeNull();
    expect(watchdog.message()).toBeNull();
    watchdog.stop();
  });

  test('stop cancels every armed timer', () => {
    const { watchdog, trips } = watch();
    watchdog.startPass();
    watchdog.stop();
    vi.advanceTimersByTime(10_000);
    expect(trips).toEqual([]);
  });
});

describe('resolveStreamTimeouts', () => {
  test('falls back to the shared defaults', () => {
    expect(resolveStreamTimeouts(undefined, {})).toEqual({
      first: STREAM_TIMEOUTS_MS.streamFirstEvent,
      idle: STREAM_TIMEOUTS_MS.streamIdle,
      body: STREAM_TIMEOUTS_MS.streamBodyTimeout,
    });
  });

  test('uses the overrides when the environment sets nothing', () => {
    expect(resolveStreamTimeouts(timeouts, {})).toEqual(timeouts);
  });

  test('the environment wins over the overrides', () => {
    expect(
      resolveStreamTimeouts(timeouts, {
        [STREAM_FIRST_EVENT_ENV]: '300',
        [STREAM_IDLE_ENV]: '400',
      }),
    ).toEqual({ first: 300, idle: 400, body: 1000 });
  });

  test('the body timeout is never shorter than a first-event or idle value from the environment', () => {
    expect(resolveStreamTimeouts(timeouts, { [STREAM_IDLE_ENV]: '4000' })).toEqual({
      first: 100,
      idle: 4000,
      body: 4000,
    });
    expect(resolveStreamTimeouts(timeouts, { [STREAM_FIRST_EVENT_ENV]: '3000' })).toEqual({
      first: 3000,
      idle: 200,
      body: 3000,
    });
  });

  test('ignores environment values that are not positive numbers', () => {
    expect(
      resolveStreamTimeouts(timeouts, {
        [STREAM_FIRST_EVENT_ENV]: 'twenty minutes',
        [STREAM_IDLE_ENV]: '0',
      }),
    ).toEqual(timeouts);
  });
});
