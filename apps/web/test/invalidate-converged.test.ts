import { todoRecordSchema } from '@cairn/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { invalidateEventQueries, STREAM_REFRESH_QUIET_MS } from '../src/api/invalidate.js';
import { type StreamQueryEvent } from '../src/api/sse-team-events.js';
import { todo } from './helpers.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const event = { type: 'step', teamId: 'team-1', conversationId: 'build-a', status: 'stopped', legacy: false } as const;

// A pushed task row whose search membership the web cache cannot decide: the pull-request
// filter needs a build the browser no longer has, so the hint stays uncertain.
const searchHint = {
  type: 'todo',
  teamId: 'team-1',
  doc: todoRecordSchema.parse({
    ...todo(1, 'building'),
    teamId: 'team-1',
    projectId: 'project-a',
    title: 'Ship the release',
    latestBuildId: null,
    createdBy: 'user-1',
    ownerId: null,
    sourceBuildId: null,
    sourceKind: null,
    sourceRef: null,
  }),
} satisfies StreamQueryEvent;

const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

afterEach(() => {
  qc.clear();
  vi.useRealTimers();
});

test('an empty mount read is cancelled and replaced rather than swallowing the event', async () => {
  const queryKey = ['messages', 'build-a', 'pages'];
  const first = deferred<string[]>();
  const cancelled = vi.fn();
  const queryFn = vi.fn<({ signal }: { signal: AbortSignal }) => Promise<string[]>>()
    .mockImplementationOnce(({ signal }) => {
      signal.addEventListener('abort', cancelled);
      return first.promise;
    })
    .mockResolvedValue(['saved plan']);
  const observer = new QueryObserver(qc, { queryKey, queryFn });
  const stop = observer.subscribe(() => {});
  const refresh = invalidateEventQueries(qc, event);
  first.resolve([]);
  await refresh;

  expect(cancelled).toHaveBeenCalledOnce();
  expect(queryFn).toHaveBeenCalledTimes(2);
  expect(observer.getCurrentResult().data).toEqual(['saved plan']);
  stop();
});

test('a failed mount read gets a new attempt when a related event arrives', async () => {
  const queryKey = ['messages', 'build-a', 'pages'];
  const queryFn = vi.fn<() => Promise<string[]>>()
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValue(['saved plan']);
  const observer = new QueryObserver(qc, { queryKey, queryFn });
  const stop = observer.subscribe(() => {});
  await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
  await invalidateEventQueries(qc, event);

  expect(queryFn).toHaveBeenCalledTimes(2);
  expect(observer.getCurrentResult().data).toEqual(['saved plan']);
  stop();
});

test('uncertain search hints wait for a quiet period and the running read, then refresh once', async () => {
  vi.useFakeTimers();
  const queryKey = ['search', 'pr:any'];
  const first = deferred<string[]>();
  const cancelled = vi.fn();
  const queryFn = vi.fn<({ signal }: { signal: AbortSignal }) => Promise<string[]>>()
    .mockImplementationOnce(({ signal }) => {
      signal.addEventListener('abort', cancelled);
      return first.promise;
    })
    .mockResolvedValue(['new result']);
  const observer = new QueryObserver(qc, { queryKey, queryFn, staleTime: Infinity });
  const stop = observer.subscribe(() => {});
  await invalidateEventQueries(qc, searchHint);
  expect(qc.getQueryState(queryKey)?.isInvalidated).toBe(true);
  await vi.advanceTimersByTimeAsync(STREAM_REFRESH_QUIET_MS - 1);
  await invalidateEventQueries(qc, searchHint);
  await vi.advanceTimersByTimeAsync(STREAM_REFRESH_QUIET_MS);
  expect(queryFn).toHaveBeenCalledTimes(1);
  expect(cancelled).not.toHaveBeenCalled();

  first.resolve(['earlier result']);
  await vi.advanceTimersByTimeAsync(STREAM_REFRESH_QUIET_MS * 2);
  expect(queryFn).toHaveBeenCalledTimes(2);
  expect(cancelled).not.toHaveBeenCalled();
  expect(observer.getCurrentResult().data).toEqual(['new result']);
  stop();
});
