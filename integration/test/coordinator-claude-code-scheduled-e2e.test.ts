import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadDaemonConfig } from '../../apps/daemon/src/config.js';
import { createDaemonLogger } from '../../apps/daemon/src/log.js';
import type { MachineHandle } from '../../apps/daemon/src/machine-loop.js';
import { statePaths } from '../../apps/daemon/src/state.js';
import { chiefMessage, schedule, step as stepTable } from '../../apps/server/src/db/schema.js';
import { scheduleChiefThreadTurn } from '../../apps/server/src/services/chief.js';
import { setCoordinatorInServer } from '../../apps/server/src/services/coordinator-context.js';
import { createSchedule } from '../../apps/server/src/services/schedules.js';
import { makeTestTempDir } from '../../scripts/test-tmpdir.mjs';
import {
  api,
  bootRealServer,
  daemonLogLines,
  type RealServer,
  runTestDaemon,
  waitFor,
} from './helpers.js';
import { type StubLlm, startStubLlm } from './stub-llm.js';

const FAKE = resolve(__dirname, '../../apps/daemon/test/fixtures/fake-claude.mjs');
const TOKEN = `sk-ant-oat01-${'5c4ed01e'.repeat(10)}`;
const NARRATION = 'fake claude is reading the page first';
const REPLY = 'fake claude finished the task';

let stub: StubLlm;
let server: RealServer;
let handle: MachineHandle;
let home = '';
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  setCoordinatorInServer(true);
  const userHome = makeTestTempDir('cairn-it-coord-cc-sched-user-');
  mkdirSync(join(userHome, '.claude'), { recursive: true });
  writeFileSync(
    join(userHome, '.claude', 'settings.json'),
    `${JSON.stringify({ model: 'sonnet', env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5' } })}\n`,
  );
  const fake = join(userHome, 'fake-claude-narrating.mjs');
  writeFileSync(
    fake,
    '#!/usr/bin/env node\n' +
      `process.env.FAKE_CLAUDE_NARRATE = '1';\n` +
      `await import(${JSON.stringify(`file://${FAKE}`)});\n`,
  );
  chmodSync(fake, 0o755);
  for (const [key, value] of Object.entries({
    HOME: userHome,
    CAIRN_CLAUDE_BIN: fake,
    CLAUDE_BIN: fake,
  })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  stub = await startStubLlm([{ content: 'unused' }]);
  server = await bootRealServer({ providerBaseUrl: stub.url, claimHoldMs: 1_000 });
  home = makeTestTempDir('cairn-it-coord-cc-sched-home-');
  const config = loadDaemonConfig(
    {
      serverUrl: server.url,
      apiKey: server.apiKey,
      teamId: server.teamId,
      home,
      name: 'it-coordinator-cc-scheduled',
    },
    {},
  );
  const paths = statePaths(config.home, config.workspacesDir);
  handle = await runTestDaemon({
    config,
    paths,
    logger: createDaemonLogger({ logFile: paths.daemonLog }),
    idleSleepPrevention: false,
    proxyEnv: {},
    claimBackoffBaseMs: 50,
    heartbeatIntervalMs: 500,
  });
  await waitFor(
    () => daemonLogLines(paths.daemonLog).some((l) => l.includes('[wake] push channel connected')),
    30_000,
  );
}, 120_000);

afterAll(async () => {
  await handle?.stop();
  await handle?.done;
  await server?.close();
  await stub?.close();
  if (home) rmSync(home, { recursive: true, force: true });
  setCoordinatorInServer(false);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function assistantTexts(threadId: string, since: number): string[] {
  return server.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
    .all()
    .filter((row) => row.createdAt >= since && Array.isArray(row.content))
    .map((row) => (row.content as { type?: string; text?: string }[])[0])
    .filter((block) => block?.type === 'text')
    .map((block) => block?.text ?? '');
}

const doneChiefSteps = (threadId: string) =>
  server.db
    .select()
    .from(stepTable)
    .where(eq(stepTable.buildId, threadId))
    .all()
    .filter((st) => st.kind === 'chief' && st.status === 'done').length;

describe('a scheduled firing on a Coordinator that runs on the Runner', () => {
  test('posts only its final reply, while a typed turn still shows the narration', async () => {
    const stored = await api(
      server.url,
      'POST',
      `/api/teams/${server.teamId}/claude-subscriptions`,
      { label: 'mine', token: TOKEN },
    );
    expect(stored.status).toBe(201);
    const patched = await api(
      server.url,
      'PATCH',
      `/api/teams/${server.teamId}/routing-rules/coordinator`,
      { provider: 'claude-code', modelId: 'claude-sonnet-5-5' },
    );
    expect(patched.status).toBe(200);

    const typedAt = Date.now();
    const sent = await api(server.url, 'POST', `/api/teams/${server.teamId}/chief/threads`, {
      content: 'send me the daily brief every morning at 8',
    });
    expect(sent.status).toBe(201);
    const threadId = (sent.body as { thread: { id: string } }).thread.id;
    await waitFor(() => doneChiefSteps(threadId) === 1, 120_000);
    expect(assistantTexts(threadId, typedAt)).toEqual([NARRATION, REPLY]);

    const row = createSchedule(server.svc, {
      teamId: server.teamId,
      chiefThreadId: threadId,
      kind: 'daily',
      at: Date.now() + 3_600_000,
      tz: 'UTC',
      prompt: 'Write the daily brief from the headlines page.',
      createdBy: server.svc.user.id,
    });
    const firedAt = Date.now();
    server.db.update(schedule).set({ nextRunAt: firedAt }).where(eq(schedule.id, row.id)).run();
    expect(
      scheduleChiefThreadTurn(server.svc, {
        scheduleId: row.id,
        teamId: server.teamId,
        threadId,
        prompt: row.prompt,
        createdBy: server.svc.user.id,
        now: firedAt,
        expectedNextRunAt: firedAt,
        nextRunAt: firedAt + 86_400_000,
        recurring: true,
      }),
    ).toBe('fired');
    await waitFor(() => doneChiefSteps(threadId) === 2, 120_000);
    expect(assistantTexts(threadId, firedAt)).toEqual([REPLY]);
  }, 180_000);
});
