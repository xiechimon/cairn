import type { ScheduleRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { useApiMutations } from '../src/api/hooks.js';

type Mutations = ReturnType<typeof useApiMutations>;

const clients: QueryClient[] = [];

function setup(teamId = 'team-1') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(qc);
  let mutations: Mutations | undefined;
  function Harness() {
    mutations = useApiMutations(teamId);
    return null;
  }
  renderToString(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  if (mutations === undefined) throw new Error('Mutation harness did not render');
  return { qc, mutations };
}

function schedule(id: string, overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id,
    teamId: 'team-1',
    projectId: null,
    todoId: null,
    chiefThreadId: null,
    kind: 'once',
    cron: null,
    prompt: 'remind me',
    enabled: true,
    at: 1_795_939_200_000,
    tz: 'Asia/Shanghai',
    nextRunAt: 1_795_939_200_000,
    lastRunAt: null,
    lastRunStatus: null,
    pausedReason: null,
    triggerSpec: null,
    precheckCommand: null,
    precheckTimeoutMs: 30_000,
    consecutiveFailures: 0,
    retryCount: 0,
    lastTriggerKey: null,
    lastPrecheckAt: null,
    lastPrecheckExitCode: null,
    lastPrecheckError: null,
    webhookMasked: null,
    webhookLastUsedAt: null,
    missedRunWindowMs: null,
    createdAt: 1,
    createdBy: 'owner',
    todo: null,
    thread: null,
    ...overrides,
  };
}

const rows = (qc: QueryClient) => qc.getQueryData<ScheduleRecord[]>(['schedules']);

afterEach(() => {
  vi.restoreAllMocks();
  for (const qc of clients.splice(0)) qc.clear();
});

it('createSchedule writes the returned row into the list without waiting for a refetch', async () => {
  const { qc, mutations } = setup();
  qc.setQueryData<ScheduleRecord[]>(['schedules'], [schedule('old-row')]);
  vi.spyOn(api, 'post').mockResolvedValue(schedule('new-row'));
  vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined);

  await mutations.createSchedule.mutateAsync({
    kind: 'once',
    at: 1_795_939_200_000,
    prompt: 'remind me',
    enabled: true,
  } as never);

  expect(rows(qc)?.map((row) => row.id)).toEqual(['old-row', 'new-row']);
});

it('patchSchedule shows the pause on the row as soon as the mutation starts', async () => {
  const { qc, mutations } = setup();
  qc.setQueryData<ScheduleRecord[]>(['schedules'], [schedule('row-1')]);
  let finish: ((value: ScheduleRecord) => void) | undefined;
  vi.spyOn(api, 'patch').mockImplementation(
    () => new Promise<ScheduleRecord>((resolve) => (finish = resolve)),
  );
  vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined);

  const done = mutations.patchSchedule.mutateAsync({ id: 'row-1', body: { enabled: false } });
  await vi.waitFor(() => {
    expect(rows(qc)?.[0]).toMatchObject({ enabled: false, nextRunAt: null });
  });
  finish?.(schedule('row-1', { enabled: false, nextRunAt: null }));
  await done;
});

it('patchSchedule puts the row back when the pause fails', async () => {
  const { qc, mutations } = setup();
  qc.setQueryData<ScheduleRecord[]>(['schedules'], [schedule('row-1')]);
  vi.spyOn(api, 'patch').mockRejectedValue(new Error('nope'));
  vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined);

  await expect(
    mutations.patchSchedule.mutateAsync({ id: 'row-1', body: { enabled: false } }),
  ).rejects.toThrow('nope');
  expect(rows(qc)?.[0]).toMatchObject({ enabled: true, nextRunAt: 1_795_939_200_000 });
});

it('deleteSchedule removes the row as soon as the server confirms, without a refetch', async () => {
  const { qc, mutations } = setup();
  qc.setQueryData<ScheduleRecord[]>(['schedules'], [schedule('row-1'), schedule('row-2')]);
  vi.spyOn(api, 'del').mockResolvedValue(undefined);
  vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined);

  await mutations.deleteSchedule.mutateAsync('row-1');
  expect(rows(qc)?.map((row) => row.id)).toEqual(['row-2']);
  expect(api.del).toHaveBeenCalledWith('/api/schedules/row-1');
});

it('deleteSchedule leaves the row in place while the delete is refused', async () => {
  const { qc, mutations } = setup();
  qc.setQueryData<ScheduleRecord[]>(['schedules'], [schedule('row-1'), schedule('row-2')]);
  vi.spyOn(api, 'del').mockRejectedValue(new Error('nope'));
  vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined);

  await expect(mutations.deleteSchedule.mutateAsync('row-1')).rejects.toThrow('nope');
  expect(rows(qc)?.map((row) => row.id)).toEqual(['row-1', 'row-2']);
});
