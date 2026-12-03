import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  GENAI_ATTR,
  PROVIDER_PRESET_DEFAULTS,
  SKILL_ENTRY_FILE,
  SKILL_LEARNING_NOTICE_KIND,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { startCoordinator } from '../../apps/server/src/coordinator/index.js';
import { chiefMessage, skillLearningEvent } from '../../apps/server/src/db/schema.js';
import { newRecordId } from '../../apps/server/src/lib/ids.js';
import { flushRuntimeOtel } from '../../apps/server/src/runtime-otel.js';
import { ensureChief, insertChiefMessageOnce } from '../../apps/server/src/services/chief.js';
import { insertCoordinatorThread } from '../../apps/server/src/services/chief-store.js';
import { ensureMemoryIndex, memoryDocumentVersion } from '../../apps/server/src/services/memory.js';
import { executeMemoryDocumentTool } from '../../apps/server/src/services/memory-documents.js';
import { coordinatorMemoryOwner } from '../../apps/server/src/services/routing-rules.js';
import {
  listSuppressedSkills,
  parseSkillLearningAnswer,
  SKILL_ANSWER_SHAPE,
} from '../../apps/server/src/services/skill-learning.js';
import { readSkillFile } from '../../apps/server/src/services/skills.js';
import { bootServer, req, type TestServer } from '../../apps/server/test/helpers.js';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';
import type { BrokeredModel } from '../harness/script.js';
import { activateInServer, deactivateInServer } from '../harness/world.js';
import {
  loadSkillLearningCases,
  passTimeline,
  resolveCaseSecrets,
  skillFilesIn,
} from './runner.js';
import { scoreSuite } from './scorers.js';
import type {
  CaseExecutionRecord,
  PassExecutionSnapshot,
  ServerModelCall,
  SkillLearningCase,
  SkillLearningScorecard,
  UndoSnapshot,
} from './types.js';

const MINUTE = 60_000;
const IDLE_FLUSH_DUE_MS = 11 * MINUTE;
const CONSOLIDATION_DUE_MS = 31 * MINUTE;
const RETRY_STEP_MS = 31 * MINUTE;
const NEXT_REVIEW_MS = 6 * 60 * MINUTE + MINUTE;
const REVIEW_ATTEMPTS = 4;
const RATE_LIMIT_PAUSE_MS = 45_000;

export interface E2eOptions {
  model: BrokeredModel;
  cases?: readonly SkillLearningCase[];
  casesDir?: string;
  log?: (line: string) => void;
  onRecord?: (record: CaseExecutionRecord) => void;
}

interface CapturedSpan {
  name: string;
  attributes: Record<string, unknown>;
  error: string | null;
}

interface TappedCall {
  url: string;
  prompt: string;
  answer: string;
}

function attributeValue(value: Record<string, unknown> | undefined): unknown {
  if (value === undefined) return undefined;
  if ('stringValue' in value) return value.stringValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('boolValue' in value) return value.boolValue;
  if ('arrayValue' in value) {
    const items = (value.arrayValue as { values?: Record<string, unknown>[] }).values ?? [];
    return items.map(attributeValue);
  }
  return undefined;
}

async function startSpanSink(): Promise<{
  url: string;
  take: () => CapturedSpan[];
  close: () => Promise<void>;
}> {
  let spans: CapturedSpan[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          resourceSpans?: {
            scopeSpans?: {
              spans?: {
                name: string;
                attributes?: { key: string; value: Record<string, unknown> }[];
                status?: { code?: number; message?: string };
              }[];
            }[];
          }[];
        };
        for (const resource of body.resourceSpans ?? []) {
          for (const scope of resource.scopeSpans ?? []) {
            for (const span of scope.spans ?? []) {
              spans.push({
                name: span.name,
                attributes: Object.fromEntries(
                  (span.attributes ?? []).map((a) => [a.key, attributeValue(a.value)]),
                ),
                error: span.status?.code === 2 ? (span.status.message ?? 'error') : null,
              });
            }
          }
        }
      } catch {}
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    take: () => {
      const taken = spans;
      spans = [];
      return taken;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function streamedText(body: string): string {
  if (!body.includes('data:')) {
    try {
      const parsed = JSON.parse(body) as { choices?: { message?: { content?: string } }[] };
      return parsed.choices?.map((c) => c.message?.content ?? '').join('') ?? '';
    } catch {
      return '';
    }
  }
  let text = '';
  for (const line of body.split('\n')) {
    const data = line.startsWith('data:') ? line.slice(5).trim() : '';
    if (data === '' || data === '[DONE]') continue;
    try {
      const chunk = JSON.parse(data) as { choices?: { delta?: { content?: string | null } }[] };
      for (const choice of chunk.choices ?? []) text += choice.delta?.content ?? '';
    } catch {}
  }
  return text;
}

function promptOf(body: unknown): string {
  if (typeof body !== 'string') return '';
  try {
    const parsed = JSON.parse(body) as {
      messages?: { role: string; content: string | { type: string; text?: string }[] }[];
    };
    return (parsed.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) =>
        typeof m.content === 'string'
          ? m.content
          : m.content.map((block) => block.text ?? '').join(''),
      )
      .join('\n');
  } catch {
    return '';
  }
}

interface ProviderTap {
  take: () => TappedCall[];
  settle: () => Promise<void>;
  restore: () => void;
}

function tapProviderFetch(baseUrl: string): ProviderTap {
  const original = globalThis.fetch;
  const pending: Promise<TappedCall>[] = [];
  let calls: TappedCall[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const response = await original(input, init);
    if (url.startsWith(baseUrl)) {
      const prompt = promptOf(init?.body);
      pending.push(
        response
          .clone()
          .text()
          .then((body) => ({ url, prompt, answer: streamedText(body) }))
          .catch(() => ({ url, prompt, answer: '' })),
      );
    }
    return response;
  }) as typeof fetch;
  return {
    take: () => {
      const taken = calls;
      calls = [];
      return taken;
    },
    settle: async () => {
      calls.push(...(await Promise.all(pending.splice(0))));
    },
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function installVirtualClock(): { advance: (ms: number) => void; restore: () => void } {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  Date.now = () => realNow() + offset;
  return {
    advance: (ms) => {
      offset += ms;
    },
    restore: () => {
      Date.now = realNow;
    },
  };
}

function summaryCalls(spans: readonly CapturedSpan[]): ServerModelCall[] {
  return spans
    .filter((span) => span.name.startsWith('summary '))
    .map((span) => {
      const finish = span.attributes[GENAI_ATTR.responseFinishReasons];
      return {
        stage: String(span.attributes['cairn.compaction.stage'] ?? span.name.slice(8)),
        provider: String(span.attributes[GENAI_ATTR.providerName] ?? ''),
        model: String(span.attributes[GENAI_ATTR.requestModel] ?? ''),
        finishReason: Array.isArray(finish) ? String(finish[0] ?? '') : null,
        inputTokens: Number(span.attributes[GENAI_ATTR.usageInputTokens] ?? 0),
        outputTokens: Number(span.attributes[GENAI_ATTR.usageOutputTokens] ?? 0),
        error: span.error,
      };
    });
}

function presetModel(model: BrokeredModel) {
  const preset = PROVIDER_PRESET_DEFAULTS[model.providerId];
  const known = preset?.models.find((m) => m.id === model.modelId);
  return {
    authHeader: preset?.authHeader,
    entry: known ?? { id: model.modelId, name: model.modelId },
  };
}

async function api(s: TestServer, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await req(s.app, method, path, body);
  const text = await response.text();
  if (response.status >= 300) throw new Error(`${method} ${path} -> ${response.status}: ${text}`);
  return text === '' ? null : (JSON.parse(text) as unknown);
}

function storedContent(turn: { role: 'user' | 'assistant'; text: string }): unknown {
  return turn.role === 'user' ? turn.text : [{ type: 'text', text: turn.text }];
}

function seedTeamMemory(s: TestServer, teamId: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  const agentId = coordinatorMemoryOwner(s.db, teamId);
  if (agentId === undefined) throw new Error('eval(skill-learning): the team has no memory owner');
  const index = ensureMemoryIndex(s.db, { agentId, teamId, projectId: null });
  executeMemoryDocumentTool(
    s.db,
    { agentId, teamId, projectId: null, source: 'eval-seed' },
    'update_memory',
    {
      scope: 'team',
      file: 'MEMORY.md',
      baseVersion: memoryDocumentVersion(index),
      content: lines.join('\n'),
    },
  );
}

async function storedMemoryText(s: TestServer, teamId: string): Promise<string> {
  const rows = (await api(s, 'GET', `/api/teams/${teamId}/memories?includeInvalid=true`)) as {
    title: string;
    content: string;
  }[];
  return rows.map((row) => `${row.title}\n${row.content}`).join('\n\n');
}

export async function runSkillLearningE2e(options: E2eOptions): Promise<SkillLearningScorecard> {
  const startedMs = performance.now();
  const cases = options.cases ? [...options.cases] : loadSkillLearningCases(options.casesDir);
  const log = options.log ?? (() => {});
  const sink = await startSpanSink();
  const previousEndpoint = process.env.CAIRN_OTEL_ENDPOINT;
  process.env.CAIRN_OTEL_ENDPOINT = sink.url;
  const tap = tapProviderFetch(options.model.baseUrl);
  const clock = installVirtualClock();
  try {
    const records: CaseExecutionRecord[] = [];
    for (const testCase of cases) {
      const record = await executeE2eCase(testCase, options.model, { sink, tap, clock });
      records.push(record);
      options.onRecord?.(record);
      const pass = record.primaryPass;
      log(
        `${testCase.id}: ${pass.plannedAction ?? 'noop'}${pass.appliedSkillName ? `(${pass.appliedSkillName})` : ''} events=${record.eventRowsInDb.map((e) => `${e.status}${e.summary ? `:${e.summary}` : ''}`).join(',')} calls=${pass.serverCalls.map((c) => c.stage).join(',')}${pass.error ? ` error=${pass.error}` : ''}`,
      );
    }
    return scoreSuite('e2e', cases, records, Math.round(performance.now() - startedMs), {
      provider: options.model.providerId,
      model: options.model.modelId,
      baseUrl: options.model.baseUrl,
    });
  } finally {
    clock.restore();
    tap.restore();
    if (previousEndpoint === undefined) delete process.env.CAIRN_OTEL_ENDPOINT;
    else process.env.CAIRN_OTEL_ENDPOINT = previousEndpoint;
    await sink.close();
  }
}

interface Instruments {
  sink: Awaited<ReturnType<typeof startSpanSink>>;
  tap: ProviderTap;
  clock: ReturnType<typeof installVirtualClock>;
}

async function executeE2eCase(
  rawCase: SkillLearningCase,
  model: BrokeredModel,
  instruments: Instruments,
): Promise<CaseExecutionRecord> {
  const startedMs = performance.now();
  const { resolvedCase, materializedSecrets } = resolveCaseSecrets(rawCase);
  const s = bootServer({});
  activateInServer();
  const storageDir = makeTestTempDir('eval-sl-e2e-');
  const teamId = s.team.id;
  let coordinator: ReturnType<typeof startCoordinator> | undefined;
  try {
    const preset = presetModel(model);
    await api(s, 'POST', `/api/teams/${teamId}/providers`, {
      providerId: model.providerId,
      label: model.label,
      baseUrl: model.baseUrl,
      api: model.api,
      ...(preset.authHeader === undefined ? {} : { authHeader: preset.authHeader }),
      apiKey: model.apiKey,
      models: [preset.entry],
    });
    await api(s, 'PATCH', `/api/teams/${teamId}/routing-rules/coordinator`, {
      provider: model.providerId,
      modelId: model.modelId,
    });
    for (const seed of resolvedCase.seedSkills) {
      await api(s, 'POST', `/api/skills?teamId=${teamId}`, {
        name: seed.name,
        description: seed.description,
        files: [{ path: SKILL_ENTRY_FILE, content: seed.content }],
      });
    }

    const running = startCoordinator({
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
        dataDir: s.dataDir,
        convHub: s.convHub,
      },
      storageDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      tickMs: 3_600_000,
      skillLearningMaxTeamSkills: resolvedCase.maxTeamSkills,
    });
    coordinator = running;
    await running.idle();

    const chiefDeps = { db: s.db, hub: s.hub, user: s.user, convHub: s.convHub };
    const thread = insertCoordinatorThread(chiefDeps, ensureChief(chiefDeps, teamId), null).row;

    const write = (role: 'system' | 'user' | 'assistant', content: unknown, at: number) =>
      insertChiefMessageOnce(s.db, {
        id: newRecordId(),
        threadId: thread.id,
        role,
        content,
        createdAt: at,
        projectId: null,
      });

    seedTeamMemory(s, teamId, resolvedCase.seedMemories);

    const seedPass = (
      transcript: SkillLearningCase['transcript'],
      workSteps: SkillLearningCase['workSteps'],
      notices: SkillLearningCase['earlierNotices'],
    ) => {
      const total = notices.length + transcript.length + workSteps.length;
      let at = Date.now() - total * 1_000;
      for (const notice of notices) {
        at += 1_000;
        write(
          'system',
          JSON.stringify({
            kind: SKILL_LEARNING_NOTICE_KIND,
            eventId: newRecordId(),
            action: notice.action,
            skillId: notice.skillName,
            skillName: notice.skillName,
            summary: notice.summary,
            undoneAt: notice.undoneAt ?? null,
          }),
          at,
        );
      }
      for (const item of passTimeline(transcript, workSteps)) {
        at += 1_000;
        if (item.kind === 'turn') {
          write(item.turn.role, storedContent(item.turn), at);
          continue;
        }
        const { step } = item;
        const callId = newRecordId();
        write(
          'assistant',
          {
            kind: 'toolcall',
            call: {
              id: callId,
              name: step.name,
              arguments: step.arguments,
              startedAt: at,
              result: [{ type: 'text', text: step.result }],
              isError: step.isError,
              endedAt: at,
            },
          },
          at,
        );
      }
    };

    const eventCount = () =>
      s.db
        .select({ id: skillLearningEvent.id })
        .from(skillLearningEvent)
        .where(eq(skillLearningEvent.teamId, teamId))
        .all().length;

    const runIdleReview = async (
      label: string,
      firstReview: boolean,
    ): Promise<PassExecutionSnapshot> => {
      const before = eventCount();
      const spans: CapturedSpan[] = [];
      const tapped: TappedCall[] = [];
      const collect = async () => {
        await running.idle();
        await flushRuntimeOtel();
        await instruments.tap.settle();
        spans.push(...instruments.sink.take());
        tapped.push(...instruments.tap.take());
      };
      instruments.clock.advance(IDLE_FLUSH_DUE_MS);
      running.tick();
      await collect();
      instruments.clock.advance(
        (firstReview ? CONSOLIDATION_DUE_MS : NEXT_REVIEW_MS) - IDLE_FLUSH_DUE_MS,
      );
      for (let attempt = 0; attempt < REVIEW_ATTEMPTS; attempt += 1) {
        if (attempt > 0) {
          await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_PAUSE_MS * attempt));
          instruments.clock.advance(RETRY_STEP_MS);
        }
        running.tick();
        await collect();
        if (eventCount() > before) break;
      }
      return snapshotPass(s, teamId, label, before, spans, tapped);
    };

    seedPass(resolvedCase.transcript, resolvedCase.workSteps, resolvedCase.earlierNotices);
    const primaryPass = await runIdleReview('primary', true);

    let undo: UndoSnapshot | null = null;
    if (resolvedCase.undoAfterPass) {
      undo = await undoThroughApi(s, teamId, primaryPass);
    }

    const followUpPasses: PassExecutionSnapshot[] = [];
    for (const followUp of resolvedCase.followUpPasses) {
      seedPass(followUp.transcript, followUp.workSteps, []);
      followUpPasses.push(await runIdleReview(followUp.label, false));
    }

    const eventRowsInDb = s.db
      .select({
        status: skillLearningEvent.status,
        action: skillLearningEvent.action,
        skillId: skillLearningEvent.skillId,
        summary: skillLearningEvent.summary,
        createdContent: skillLearningEvent.createdContent,
      })
      .from(skillLearningEvent)
      .where(eq(skillLearningEvent.teamId, teamId))
      .all();

    return {
      caseId: resolvedCase.id,
      category: resolvedCase.category,
      title: resolvedCase.title,
      maxTeamSkills: resolvedCase.maxTeamSkills,
      seedSkillNames: resolvedCase.seedSkills.map((seed) => seed.name),
      materializedSecrets,
      primaryPass,
      undo,
      followUpPasses,
      eventRowsInDb,
      storedMemoryText: await storedMemoryText(s, teamId),
      skillFilesAfter: skillFilesIn(s.skillsDir),
      durationMs: Math.round(performance.now() - startedMs),
    };
  } finally {
    await coordinator?.close();
    deactivateInServer();
    s.dispose();
    releaseTestTempDir(storageDir);
  }
}

async function listedSkillIds(s: TestServer, teamId: string): Promise<string[]> {
  const listed = (await api(s, 'GET', `/api/skills?teamId=${teamId}`)) as { id: string }[];
  return listed.map((skill) => skill.id);
}

async function snapshotPass(
  s: TestServer,
  teamId: string,
  label: string,
  eventsBefore: number,
  spans: readonly CapturedSpan[],
  tapped: readonly TappedCall[],
): Promise<PassExecutionSnapshot> {
  const events = s.db
    .select()
    .from(skillLearningEvent)
    .where(eq(skillLearningEvent.teamId, teamId))
    .all()
    .slice(eventsBefore);
  const event = events.at(-1) ?? null;
  const serverCalls = summaryCalls(spans);
  const review = tapped.filter((call) => call.prompt.includes(SKILL_ANSWER_SHAPE)).at(-1) ?? null;
  const rawOutput = review?.answer ?? '';
  const proposed = rawOutput === '' ? null : parseSkillLearningAnswer(rawOutput);
  const applied = event?.status === 'applied' ? event : null;

  let noticeText: string | null = null;
  if (applied?.messageId) {
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, applied.messageId))
      .get();
    noticeText = typeof row?.content === 'string' ? row.content : null;
  }
  const failures = serverCalls
    .filter((call) => call.stage === 'memory-consolidation' && call.error !== null)
    .map((call) => call.error);
  return {
    label,
    prompt: review?.prompt ?? '',
    rawOutput,
    parsedProposalAction: proposed?.action ?? null,
    parsedProposalName: proposed?.name ?? null,
    plannedAction: applied?.action ?? null,
    plannedName: applied?.skillId ?? null,
    appliedEventId: applied?.id ?? null,
    appliedSkillName: applied?.skillId ?? null,
    noticeText,
    skillEntryContent:
      applied?.skillId == null
        ? null
        : readSkillFile(join(s.skillsDir, applied.skillId), SKILL_ENTRY_FILE),
    skillsAfter: await listedSkillIds(s, teamId),
    suppressedCountAfter: listSuppressedSkills(s.db, teamId).length,
    error:
      event === null
        ? `no skill review recorded by the server${failures.length > 0 ? `: ${failures.join('; ')}` : ''}`
        : null,
    reviewStatus: event?.status ?? null,
    reviewSummary: event?.summary ?? null,
    combinedReview: review?.prompt.includes('Also optionally include "skill"') ?? false,
    serverCalls,
  };
}

async function undoThroughApi(
  s: TestServer,
  teamId: string,
  primaryPass: PassExecutionSnapshot,
): Promise<UndoSnapshot> {
  const suppressed = () =>
    listSuppressedSkills(s.db, teamId).map((row) => ({
      skillId: row.skillId,
      action: row.action,
      topicSummary: row.topicSummary,
    }));
  if (primaryPass.appliedEventId === null) {
    return {
      invoked: false,
      status: null,
      skillsAfterUndo: await listedSkillIds(s, teamId),
      restoredPriorContent: null,
      noticeUndoneAt: null,
      suppressedEntriesAfterUndo: suppressed(),
      error: 'cannot undo: primary pass created no skill learning event',
    };
  }
  try {
    const undone = (await api(
      s,
      'POST',
      `/api/teams/${teamId}/skill-learning/${primaryPass.appliedEventId}/undo`,
    )) as { status: string };
    const skillsAfterUndo = await listedSkillIds(s, teamId);
    const name = primaryPass.appliedSkillName;
    const eventRow = s.db
      .select()
      .from(skillLearningEvent)
      .where(eq(skillLearningEvent.id, primaryPass.appliedEventId))
      .get();
    let noticeUndoneAt: number | null = null;
    if (eventRow?.messageId) {
      const row = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, eventRow.messageId))
        .get();
      if (typeof row?.content === 'string') {
        noticeUndoneAt = (JSON.parse(row.content) as { undoneAt?: number | null }).undoneAt ?? null;
      }
    }
    return {
      invoked: true,
      status: undone.status,
      skillsAfterUndo,
      restoredPriorContent:
        name !== null && skillsAfterUndo.includes(name)
          ? readSkillFile(join(s.skillsDir, name), SKILL_ENTRY_FILE)
          : null,
      noticeUndoneAt,
      suppressedEntriesAfterUndo: suppressed(),
      error: null,
    };
  } catch (error) {
    return {
      invoked: true,
      status: null,
      skillsAfterUndo: await listedSkillIds(s, teamId),
      restoredPriorContent: null,
      noticeUndoneAt: null,
      suppressedEntriesAfterUndo: suppressed(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
