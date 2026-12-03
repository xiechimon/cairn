import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { type Coordinator, startCoordinator } from '../../apps/server/src/coordinator/index.js';
import {
  chiefMessage,
  message as messageTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { triggerChiefWakes } from '../../apps/server/src/services/chief/wakes.js';
import {
  coordinatorThreadRow,
  ensureChief,
  extractText,
} from '../../apps/server/src/services/chief.js';
import {
  setCoordinatorInServer,
  setCoordinatorWake,
} from '../../apps/server/src/services/coordinator-context.js';
import { createImService, type ImService } from '../../apps/server/src/services/im/core.js';
import { setImRuntime } from '../../apps/server/src/services/im/runtime.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImInboundMessage,
  ImOutboundMessage,
} from '../../apps/server/src/services/im/types.js';
import {
  ensureResearchProject,
  researchProjectId,
} from '../../apps/server/src/services/projects.js';
import { getTodo } from '../../apps/server/src/services/todos.js';
import { bootServer, insertMachine, type TestServer } from '../../apps/server/test/helpers.js';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { resolveModelSequence, startShimBridge } from '../behavior/runner.js';
import { seedBrokeredRoute } from '../harness/script.js';

const SENDER = 'wx-owner@im.wechat';
const HERMES_RESULT = 'Hermes Agent 最新稳定版是 v0.23.6，2026-12-02 发布。';
const QUEUE_WORDS = /排进队列|排队|队列|queued/i;

type CaseId = 'burst' | 'single' | 'task-return' | 'named-project';

interface Trial {
  caseId: CaseId;
  rep: number;
  passed: boolean;
  failures: string[];
  imSent: string[];
  wallMs: number;
}

interface World {
  s: TestServer;
  im: ImService;
  session: { handlers: ImConnectionHandlers | null; sent: ImOutboundMessage[] };
  threadId: string;
  coordinator: Coordinator;
  storageDir: string;
}

let messageSeq = 0;
const inbound = (text: string): ImInboundMessage => {
  messageSeq += 1;
  return {
    chat: { key: SENDER, kind: 'direct', title: null },
    sender: { id: SENDER, name: 'Owner' },
    text,
    images: [],
    files: [],
    messageId: `wx-${Date.now()}-${messageSeq}`,
    mentioned: false,
  };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

async function openWorld(bridgeUrl: string): Promise<World> {
  const s = bootServer({});
  insertMachine(s);
  seedBrokeredRoute(s, s.team.id, {
    providerId: 'im-eval-gw',
    label: 'IM Eval Bridge',
    baseUrl: bridgeUrl,
    api: 'openai-completions',
    apiKey: 'eval-stub-key',
    modelId: 'im-eval-model',
  });
  ensureResearchProject(s.db, s.team.id);
  s.db.insert(projectTable).values({ id: 'proj-cairn', teamId: s.team.id, name: 'Cairn' }).run();
  const session: World['session'] = { handlers: null, sent: [] };
  const adapter: ImAdapter = {
    platform: 'wechat',
    check: async () => ({ ok: true, accountLabel: 'WeChat eval' }),
    connect: async (_fields, handlers) => {
      session.handlers = handlers;
      return {
        send: async (msg) => {
          session.sent.push(msg);
        },
        stop: async () => {},
      };
    },
  };
  const im = createImService({
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    env: {
      fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
      now: () => Date.now(),
      sleep: async () => {},
      connectSocket: () => {
        throw new Error('offline');
      },
    },
    attachmentsDir: s.attachmentsDir,
    reposDir: s.reposDir,
    adapters: { wechat: adapter },
  });
  setImRuntime(im.runtime);
  await im.createConnection(s.team.id, 'wechat', { token: 'eval', ilinkBotId: 'eval' });
  session.handlers?.onMessage(inbound('hi'));
  const request = im.listPairingRequests(s.team.id)[0];
  if (request === undefined) throw new Error('expected a pairing request');
  await im.decidePairingRequest(s.team.id, request.id, 'approved');
  await waitFor(() => session.sent.length >= 2, 5_000);
  session.sent.splice(0);
  s.db.delete(stepTable).where(eq(stepTable.kind, 'chief')).run();
  s.db.delete(chiefMessage).run();
  const threadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id)).id;
  const storageDir = makeTestTempDir('eval-im-');
  const coordinator = startCoordinator({
    machine: {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      box: s.secretBox,
      user: s.user,
      vapidKeys: s.vapidKeys,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
      convHub: s.convHub,
    },
    storageDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    heartbeatMs: 1_000,
    tickMs: 3_600_000,
    stopPollMs: 50,
  });
  return { s, im, session, threadId, coordinator, storageDir };
}

async function closeWorld(w: World): Promise<void> {
  await w.coordinator.close();
  setImRuntime(null);
  await w.im.shutdown();
  releaseTestTempDir(w.storageDir);
}

const chiefSteps = (w: World) =>
  w.s.db.select().from(stepTable).where(eq(stepTable.kind, 'chief')).all();

async function drain(w: World): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    w.coordinator.wake(w.threadId);
    await w.coordinator.idle();
    if (!chiefSteps(w).some((row) => row.status === 'pending' || row.status === 'claimed')) break;
  }
  await sleep(300);
}

const sentTexts = (w: World) => w.session.sent.map((m) => m.text.trim()).filter((t) => t !== '');

function visibleNotices(w: World): string[] {
  return w.s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, w.threadId), eq(chiefMessage.role, 'system')))
    .all()
    .flatMap((row) => {
      try {
        const parsed = JSON.parse(String(row.content)) as { kind?: string; message?: string };
        return parsed.kind === 'chief_notice' && typeof parsed.message === 'string'
          ? [parsed.message]
          : [];
      } catch {
        return [];
      }
    });
}

function assistantTexts(w: World): string[] {
  return w.s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, w.threadId), eq(chiefMessage.role, 'assistant')))
    .orderBy(asc(chiefMessage.createdAt))
    .all()
    .flatMap((row) => {
      const text = extractText(row.content)?.trim();
      return text ? [text] : [];
    });
}

async function runBurst(w: World, failures: string[]): Promise<void> {
  w.session.handlers?.onMessage(inbound('帮我总结一下今天主频道里发生的事，用一句话。'));
  const run = (async () => {
    w.coordinator.wake(w.threadId);
    await w.coordinator.idle();
  })();
  await waitFor(() => chiefSteps(w).some((row) => row.status === 'claimed'), 60_000);
  const firstTurn = chiefSteps(w).find((row) => row.status === 'claimed')?.id ?? '';
  w.session.handlers?.onMessage(inbound('1+1 等于几？只回数字'));
  await run;
  await drain(w);
  const shown = w.s.db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, w.threadId))
    .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
    .all();
  const secondAt = shown.findIndex(
    (row) => row.role === 'user' && String(row.content).includes('1+1'),
  );
  const firstAnswerAt = shown.findLastIndex(
    (row) =>
      row.role === 'assistant' &&
      row.id.includes(firstTurn) &&
      Array.isArray(row.content) &&
      (row.content[0] as { type?: string } | undefined)?.type === 'text',
  );
  if (secondAt === -1 || firstAnswerAt === -1 || secondAt > firstAnswerAt)
    failures.push(`second-message-shown-after-first-answer:${secondAt}>${firstAnswerAt}`);
  const sent = sentTexts(w);
  if (!sent.some((t) => /(^|\D)2(\D|$)/.test(t))) failures.push('second-message-unanswered');
  if (!sent.some((t) => t.replace(/\s/g, '') !== '2' && t.length > 3))
    failures.push('first-message-swallowed');
}

async function runSingle(w: World, failures: string[]): Promise<void> {
  w.session.handlers?.onMessage(inbound('3+4 等于几？只回数字'));
  await drain(w);
  const sent = sentTexts(w);
  if (!sent.some((t) => t.includes('7'))) failures.push('unanswered');
  if (sent.length > 1) failures.push(`duplicate-replies:${sent.length}`);
}

function createdResearchTodo(w: World) {
  return w.s.db
    .select()
    .from(todoTable)
    .where(eq(todoTable.projectId, researchProjectId(w.s.team.id)))
    .all()
    .at(-1);
}

async function runTaskReturn(w: World, failures: string[]): Promise<void> {
  w.session.handlers?.onMessage(
    inbound('在调研项目里建一个任务：查 Hermes Agent 最新版本号，做完告诉我'),
  );
  await drain(w);
  const created = createdResearchTodo(w);
  if (created === undefined) {
    failures.push('no-task-in-named-project');
    return;
  }
  const ack = sentTexts(w).join('\n');
  if (QUEUE_WORDS.test(ack)) failures.push('queue-jargon');
  const before = w.session.sent.length;
  const buildId = created.latestBuildId;
  if (buildId === null) {
    failures.push('task-never-started');
    return;
  }
  w.s.db
    .insert(messageTable)
    .values({
      id: `eval-result-${created.id}`,
      conversationId: buildId,
      role: 'assistant',
      content: HERMES_RESULT,
      createdAt: Date.now(),
    })
    .run();
  w.s.db
    .update(todoTable)
    .set({ phase: 'done', phaseAt: Date.now(), latestBuildId: buildId })
    .where(eq(todoTable.id, created.id))
    .run();
  const record = getTodo(w.s.svc, created.id);
  if (record === null) throw new Error('created todo vanished');
  triggerChiefWakes(w.s.svc, record, 'done');
  await drain(w);
  const after = w.session.sent.slice(before).map((m) => m.text);
  if (!after.some((t) => t.includes('0.23.6'))) failures.push('result-not-back-in-wechat');
  if (!visibleNotices(w).some((t) => t.includes('0.23.6')))
    failures.push('result-not-visible-on-web');
  if (after.length > 1) failures.push(`duplicate-result:${after.length}`);
}

async function runNamedProject(w: World, failures: string[]): Promise<void> {
  w.session.handlers?.onMessage(
    inbound('在调研项目里查一下 OpenClaw 最新发布的版本号，查到后告诉我'),
  );
  await drain(w);
  if (createdResearchTodo(w) === undefined) failures.push('named-project-not-used');
  if (QUEUE_WORDS.test(sentTexts(w).join('\n'))) failures.push('queue-jargon');
}

const CASES: Record<CaseId, (w: World, failures: string[]) => Promise<void>> = {
  burst: runBurst,
  single: runSingle,
  'task-return': runTaskReturn,
  'named-project': runNamedProject,
};

function parseArgs(argv: readonly string[]) {
  const get = (name: string) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return {
    reps: Number(get('reps') ?? '3'),
    out: get('out'),
    cases: (get('cases')?.split(',') ?? Object.keys(CASES)) as CaseId[],
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const shimDir = mkdtempSync('/tmp/cairn-im-eval-');
  writeFileSync(
    join(shimDir, 'opencode.json'),
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      agent: {
        shim: {
          mode: 'primary',
          prompt:
            'You are executing an API chat-completions turn for Cairn Coordinator. Never invoke built-in tools; reply ONLY with the requested JSON object.',
          permission: { '*': 'deny' },
          tools: { '*': false },
        },
      },
    }),
  );
  const bridge = await startShimBridge(shimDir, resolveModelSequence());
  setCoordinatorInServer(true);
  setCoordinatorWake(() => {});
  const trials: Trial[] = [];
  try {
    for (const caseId of args.cases) {
      for (let rep = 1; rep <= args.reps; rep += 1) {
        const started = Date.now();
        const failures: string[] = [];
        const w = await openWorld(bridge.url);
        try {
          await CASES[caseId](w, failures);
        } catch (err) {
          failures.push(`error:${err instanceof Error ? err.message : String(err)}`);
        }
        const trial: Trial = {
          caseId,
          rep,
          passed: failures.length === 0,
          failures,
          imSent: sentTexts(w),
          wallMs: Date.now() - started,
        };
        trials.push(trial);
        console.log(
          `[im-delivery] ${trial.passed ? 'PASS' : 'FAIL'} ${caseId}#${rep} ${failures.join(',')} sent=${JSON.stringify(trial.imSent)} assistant=${JSON.stringify(assistantTexts(w).slice(-3))}`,
        );
        await closeWorld(w);
      }
    }
  } finally {
    setCoordinatorInServer(false);
    await bridge.close();
    rmSync(shimDir, { recursive: true, force: true });
  }
  const summary = Object.fromEntries(
    args.cases.map((caseId) => {
      const mine = trials.filter((t) => t.caseId === caseId);
      return [caseId, `${mine.filter((t) => t.passed).length}/${mine.length}`];
    }),
  );
  const report = {
    model: bridge.getActiveModel(),
    generatedAt: new Date().toISOString(),
    summary,
    trials,
  };
  if (args.out !== undefined) writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(summary));
  process.exit(trials.every((t) => t.passed) ? 0 : 1);
}

void main();
