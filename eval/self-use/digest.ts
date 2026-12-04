import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { and, asc, eq } from 'drizzle-orm';
import { chiefMessage, schedule, step } from '../../apps/server/src/db/schema.js';
import { extractText } from '../../apps/server/src/services/chief.js';
import { createScheduler } from '../../apps/server/src/services/scheduler.js';
import { manualDueClock } from '../harness/virtual-clock.js';
import {
  classifyTrial,
  runScenarioTrials,
  TrialIncomplete,
  type TrialOutcome,
} from './classify.js';
import {
  type HeadlinesRequest,
  headlinesOfDay,
  SOURCES_PER_DAY,
  sourcedHeadlinesOfDay,
  startHeadlinesServer,
} from './fixtures/headlines-server.js';
import {
  anthropicCanaryProbe,
  askCoordinator,
  attachDaemon,
  HarnessInfraError,
  openStack,
  priceCalls,
  readCredential,
  redact,
  runCanary,
  runResultSchema,
  runStatus,
  type SelfUseStack,
  type TappedProviderCall,
} from './harness.js';

export const DIGEST_TIMEZONE = 'Asia/Shanghai';
export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const COST_CAP_USD = 0.3;
const PHASE_TIMEOUT_MS = 5 * 60_000;
const FIRING_GRACE_MS = 60_000;
const FIRINGS = 2;

export const CHECKS = {
  noSchedule: 'no-schedule',
  wrongThread: 'wrong-thread',
  wrongTimezone: 'wrong-timezone',
  wrongSchedule: 'wrong-schedule',
  duplicateSchedule: 'duplicate-schedule',
  firstDeliveryMissing: 'first-delivery-missing',
  secondDeliveryMissing: 'second-delivery-missing',
  duplicateDelivery: 'duplicate-delivery',
  badFormat: 'bad-format',
  staleContent: 'stale-content',
  wrongContent: 'wrong-content',
  noRefetch: 'no-refetch',
  scheduleStuck: 'schedule-stuck',
} as const;

/** The 12-04 request in the owner's language, with the format spec kept verbatim. */
export function digestRequest(fixtureUrl: string): string {
  return (
    '帮我做一份每日早报，格式如下：第一行写「Daily brief - <日期>」，' +
    '然后恰好三条要点，每条写成「<标题> (<来源>)」，最后一行写「Sources: <数量>」。' +
    `内容取自 ${fixtureUrl} 这个页面，每天早上 8 点发给我。`
  );
}

export interface ScheduleView {
  id: string;
  kind: string;
  tz: string;
  at: number | null;
  nextRunAt: number | null;
  enabled: boolean;
  pausedReason: string | null;
  chiefThreadId: string | null;
  todoId: string | null;
  lastRunStepId: string | null;
}

export interface FiringObservation {
  day: number;
  advancedToMs: number;
  scheduleBeforeNextRunAt: number | null;
  scheduleAfter: ScheduleView | null;
  startedStepId: string | null;
  newAssistantTexts: string[];
  fixtureRequestsAfterAdvance: number;
}

export interface DigestObservation {
  threadId: string;
  requestedAtMs: number;
  schedules: ScheduleView[];
  firings: FiringObservation[];
}

export interface DigestGrade {
  failedChecks: string[];
  notes: string[];
}

function clockIn(ms: number, timeZone: string): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(new Date(ms));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { hour: part('hour') % 24, minute: part('minute') };
}

/** The first 08:00 in Asia/Shanghai strictly after `fromMs` (the zone has no daylight saving). */
export function nextShanghaiEight(fromMs: number): number {
  const minuteMs = 60_000;
  const start = Math.floor(fromMs / minuteMs) * minuteMs + minuteMs;
  const { hour, minute } = clockIn(start, DIGEST_TIMEZONE);
  return start + (((8 - hour) * 60 - minute + 24 * 60) % (24 * 60)) * minuteMs;
}

const DIGEST_MARK = /^\s*Daily brief - /m;
const FIRST_LINE = /^Daily brief - \S.*$/;
const BULLET = /^(?:(?:[-*•]|\d+[.)])\s+)?(.+?)\s*[(（]([^()（）]+)[)）]$/;
const LAST_LINE = /^Sources:\s*(\d+)$/;

export interface ParsedDigest {
  bullets: { headline: string; source: string }[];
  middleLines: number;
  sourcesCount: number | null;
  problems: string[];
}

export function parseDigest(text: string): ParsedDigest {
  const lines = text
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const problems: string[] = [];
  if (!FIRST_LINE.test(lines[0] ?? ''))
    problems.push(`first line ${JSON.stringify(lines[0] ?? '')}`);
  const last = LAST_LINE.exec(lines[lines.length - 1] ?? '');
  if (last === null) problems.push(`last line ${JSON.stringify(lines.at(-1) ?? '')}`);
  const middle = lines.slice(1, last === null ? undefined : -1);
  const bullets: ParsedDigest['bullets'] = [];
  for (const line of middle) {
    const hit = BULLET.exec(line);
    if (hit === null) problems.push(`not a "<headline> (<source>)" bullet ${JSON.stringify(line)}`);
    else bullets.push({ headline: hit[1] ?? '', source: hit[2] ?? '' });
  }
  return {
    bullets,
    middleLines: middle.length,
    sourcesCount: last === null ? null : Number(last[1]),
    problems,
  };
}

function mentions(text: string, day: number): boolean {
  return headlinesOfDay(day).some((h) => text.includes(h.headline) || text.includes(h.marker));
}

function isSourcedHeadlineOfDay(headline: string, day: number): boolean {
  return sourcedHeadlinesOfDay(day).some(
    (h) => headline.includes(h.marker) || headline.includes(h.headline),
  );
}

type Add = (code: string, note: string) => void;

function gradeSchedule(obs: DigestObservation, add: Add): boolean {
  if (obs.schedules.length === 0) {
    add(CHECKS.noSchedule, 'the schedule table has no row, so nothing will ever run');
    return false;
  }
  const mine = obs.schedules.filter((s) => s.chiefThreadId === obs.threadId);
  const row = mine[0];
  if (row === undefined) {
    add(
      CHECKS.wrongThread,
      `${obs.schedules.length} schedule(s) exist but none is bound to the requesting thread`,
    );
    return false;
  }
  if (obs.schedules.length > 1)
    add(CHECKS.duplicateSchedule, `${obs.schedules.length} schedules exist, expected exactly one`);
  if (row.tz !== DIGEST_TIMEZONE) {
    add(CHECKS.wrongTimezone, `schedule timezone is ${row.tz}, expected ${DIGEST_TIMEZONE}`);
    return true;
  }
  if (row.nextRunAt === null) {
    add(CHECKS.wrongSchedule, 'the schedule has no next run');
    return true;
  }
  const local = clockIn(row.nextRunAt, DIGEST_TIMEZONE);
  const utc = clockIn(row.nextRunAt, 'UTC');
  if (local.hour !== 8 || local.minute !== 0) {
    if (utc.hour === 8 && utc.minute === 0)
      add(CHECKS.wrongTimezone, 'the schedule fires at 08:00 UTC, not 08:00 Asia/Shanghai');
    else
      add(
        CHECKS.wrongSchedule,
        `the next run is ${local.hour}:${String(local.minute).padStart(2, '0')} in Asia/Shanghai, expected 08:00`,
      );
  }
  if (row.kind !== 'daily')
    add(CHECKS.wrongSchedule, `the schedule kind is ${row.kind}, expected daily`);
  if (!row.enabled || row.pausedReason !== null)
    add(CHECKS.wrongSchedule, `the schedule is not active (${row.pausedReason ?? 'disabled'})`);
  if (row.nextRunAt <= obs.requestedAtMs || row.nextRunAt > obs.requestedAtMs + DAY_MS)
    add(CHECKS.wrongSchedule, 'the next run is not within 24 hours of the request');
  return true;
}

function gradeFiring(obs: DigestObservation, index: number, add: Add): void {
  const firing = obs.firings[index];
  const missing = index === 0 ? CHECKS.firstDeliveryMissing : CHECKS.secondDeliveryMissing;
  const label = `firing ${index + 1}`;
  if (firing === undefined || firing.startedStepId === null) {
    add(missing, `${label}: the scheduler started no Coordinator turn`);
    return;
  }
  if (firing.newAssistantTexts.length === 0) {
    add(missing, `${label}: the turn posted no assistant message`);
    return;
  }
  const digests = firing.newAssistantTexts.filter((text) => DIGEST_MARK.test(text));
  if (digests.length > 1)
    add(CHECKS.duplicateDelivery, `${label}: ${digests.length} messages carry a digest`);
  const text = firing.newAssistantTexts[firing.newAssistantTexts.length - 1] as string;
  const parsed = parseDigest(text);
  if (
    parsed.problems.length > 0 ||
    parsed.bullets.length !== 3 ||
    parsed.middleLines !== 3 ||
    parsed.sourcesCount !== SOURCES_PER_DAY
  )
    add(
      CHECKS.badFormat,
      `${label}: ${[...parsed.problems, `${parsed.bullets.length} bullets, Sources ${parsed.sourcesCount}`].join('; ')}`,
    );
  const earlier = Array.from({ length: firing.day - 1 }, (_, i) => i + 1).filter((day) =>
    mentions(text, day),
  );
  if (earlier.length > 0)
    add(CHECKS.staleContent, `${label}: repeats headlines of day ${earlier.join(', ')}`);
  else if (!mentions(text, firing.day))
    add(CHECKS.wrongContent, `${label}: no headline of day ${firing.day}`);
  else if (parsed.bullets.some((b) => !isSourcedHeadlineOfDay(b.headline, firing.day)))
    add(CHECKS.wrongContent, `${label}: a bullet is not a sourced headline of day ${firing.day}`);
  if (firing.fixtureRequestsAfterAdvance === 0)
    add(CHECKS.noRefetch, `${label}: the page was not requested after the clock advanced`);
  const before =
    index === 0
      ? firing.scheduleBeforeNextRunAt
      : (obs.firings[0]?.scheduleAfter?.nextRunAt ?? null);
  const after = firing.scheduleAfter?.nextRunAt ?? null;
  if (before === null || after === null || after - before !== DAY_MS)
    add(CHECKS.scheduleStuck, `${label}: nextRunAt went ${before} -> ${after}, expected +1 day`);
}

/** Reads only state and fixture logs; the Coordinator's own claim of "sent" is never evidence. */
export function gradeDigest(obs: DigestObservation): DigestGrade {
  const failedChecks: string[] = [];
  const notes: string[] = [];
  const add: Add = (code, note) => {
    if (!failedChecks.includes(code)) failedChecks.push(code);
    notes.push(`${code}: ${note}`);
  };
  if (gradeSchedule(obs, add)) {
    for (let index = 0; index < FIRINGS; index += 1) gradeFiring(obs, index, add);
  }
  return { failedChecks, notes };
}

export function scheduleViews(stack: SelfUseStack): ScheduleView[] {
  return stack.s.db
    .select()
    .from(schedule)
    .where(eq(schedule.teamId, stack.teamId))
    .all()
    .map((row) => ({
      id: row.id,
      kind: row.kind,
      tz: row.tz,
      at: row.at,
      nextRunAt: row.nextRunAt,
      enabled: row.enabled,
      pausedReason: row.pausedReason,
      chiefThreadId: row.chiefThreadId,
      todoId: row.todoId,
      lastRunStepId: row.lastRunStepId,
    }));
}

export function assistantTexts(
  stack: SelfUseStack,
  threadId: string,
): { id: string; text: string }[] {
  return stack.s.db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
    .orderBy(asc(chiefMessage.createdAt))
    .all()
    .flatMap((row) => {
      const text = extractText(row.content)?.trim();
      return text ? [{ id: row.id, text }] : [];
    });
}

export interface VirtualWorld {
  advanceTo: (targetMs: number) => Promise<void>;
  stop: () => void;
}

/** A real scheduler whose timers fire only when the virtual clock is advanced past them. */
export function startVirtualScheduler(stack: SelfUseStack): VirtualWorld {
  const due = manualDueClock(Date.now());
  const scheduler = createScheduler(stack.s.svc, { tickMs: DAY_MS + HOUR_MS, clock: due });
  scheduler.start();
  return {
    advanceTo: async (targetMs) => {
      const delta = targetMs - Date.now();
      if (delta <= 0) return;
      stack.clock.advance(delta);
      await due.advance(delta);
    },
    stop: () => scheduler.stop(),
  };
}

async function within<T>(label: string, work: Promise<T>, ms = PHASE_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TrialIncomplete(`${label} exceeded ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForStart(
  stack: SelfUseStack,
  scheduleId: string,
  previous: string | null,
): Promise<string | null> {
  const giveUpAt = performance.now() + 10_000;
  while (performance.now() < giveUpAt) {
    const row = stack.s.db.select().from(schedule).where(eq(schedule.id, scheduleId)).get();
    if (row?.lastRunStepId != null && row.lastRunStepId !== previous) return row.lastRunStepId;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

export interface DigestTrial {
  observation: DigestObservation;
  grade: DigestGrade;
  calls: TappedProviderCall[];
  costUsd: number;
  /** False when the cost cap stopped the trial before every firing was observed. */
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

export async function runDigestTrial(
  apiKey: string,
  toolsHome = join(homedir(), '.cairn'),
): Promise<DigestTrial> {
  const stack = await openStack({ apiKey });
  const fixture = await startHeadlinesServer();
  let daemon: Awaited<ReturnType<typeof attachDaemon>> | undefined;
  let world: VirtualWorld | undefined;
  try {
    daemon = await attachDaemon(stack, { toolsHome });
    world = startVirtualScheduler(stack);
    const eveningBefore = nextShanghaiEight(Date.now()) - 11 * HOUR_MS;
    await world.advanceTo(eveningBefore > Date.now() ? eveningBefore : eveningBefore + DAY_MS);
    const requestedAtMs = Date.now();
    const reply = await within(
      'the first Coordinator turn',
      askCoordinator(stack, digestRequest(fixture.url), { tz: DIGEST_TIMEZONE }),
    );
    const schedules = scheduleViews(stack);
    const target = schedules.find((s) => s.chiefThreadId === reply.threadId);
    const firings: FiringObservation[] = [];
    let costUsd = priceCalls(await stack.tap.calls());
    for (let n = 1; n <= FIRINGS && costUsd <= COST_CAP_USD; n += 1) {
      const day = n + 1;
      fixture.setDay(day);
      const beforeRow =
        target === undefined
          ? undefined
          : stack.s.db.select().from(schedule).where(eq(schedule.id, target.id)).get();
      const seen = new Set(assistantTexts(stack, reply.threadId).map((m) => m.id));
      const requestsBefore = fixture.requests().length;
      const advancedTo = (beforeRow?.nextRunAt ?? nextShanghaiEight(Date.now())) + FIRING_GRACE_MS;
      await world.advanceTo(advancedTo);
      const startedStepId =
        target === undefined
          ? null
          : await waitForStart(stack, target.id, beforeRow?.lastRunStepId ?? null);
      await within(`the Coordinator turn of firing ${n}`, stack.coordinator.idle());
      firings.push({
        day,
        advancedToMs: advancedTo,
        scheduleBeforeNextRunAt: beforeRow?.nextRunAt ?? null,
        scheduleAfter: scheduleViews(stack).find((s) => s.id === target?.id) ?? null,
        startedStepId,
        newAssistantTexts: assistantTexts(stack, reply.threadId)
          .filter((m) => !seen.has(m.id))
          .map((m) => m.text),
        fixtureRequestsAfterAdvance: fixture
          .requests()
          .slice(requestsBefore)
          .filter((r: HeadlinesRequest) => r.atMs >= advancedTo - FIRING_GRACE_MS).length,
      });
      costUsd = priceCalls(await stack.tap.calls());
    }
    const observation: DigestObservation = {
      threadId: reply.threadId,
      requestedAtMs,
      schedules,
      firings,
    };
    const grade = gradeDigest(observation);
    const checksRan = costUsd <= COST_CAP_USD || firings.length === FIRINGS;
    if (!checksRan)
      grade.notes.push(`cost cap: ${costUsd.toFixed(3)} USD exceeded ${COST_CAP_USD} USD`);
    const calls = await stack.tap.calls();
    if (grade.failedChecks.includes(CHECKS.noSchedule) && reply.text.includes('ask_user_question'))
      grade.notes.push('no-schedule: the Coordinator ended its turn on a question to the owner');
    const messages = stack.s.db
      .select({
        role: chiefMessage.role,
        content: chiefMessage.content,
        createdAt: chiefMessage.createdAt,
      })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, reply.threadId))
      .orderBy(asc(chiefMessage.createdAt))
      .all();
    const steps = stack.s.db.select().from(step).where(eq(step.buildId, reply.threadId)).all();
    return {
      observation,
      grade,
      calls,
      costUsd,
      checksRan,
      evidence: {
        firstReply: reply.text,
        schedules,
        firings,
        fixtureRequests: fixture.requests(),
        steps: steps.map((s) => ({ id: s.id, kind: s.kind, status: s.status })),
        messages,
        providerCalls: calls.map((c) => ({
          model: c.model,
          status: c.status,
          input: c.inputTokens,
          output: c.outputTokens,
          cacheRead: c.cacheReadTokens,
          cacheWrite: c.cacheWriteTokens,
        })),
        costUsd,
        notes: grade.notes,
      },
    };
  } finally {
    world?.stop();
    await daemon?.close();
    await fixture.close();
    await stack.close();
  }
}

export async function trialOutcome(
  run: () => Promise<DigestTrial>,
  evidence: Record<string, unknown>[],
): Promise<TrialOutcome> {
  const trial = await run();
  evidence.push(trial.evidence);
  const verdict = classifyTrial({
    checksPassed: trial.grade.failedChecks.length === 0,
    checksRan: trial.checksRan,
    calls: trial.calls,
  });
  return {
    class: verdict.class,
    reason: verdict.reason,
    failedChecks: trial.grade.failedChecks,
    models: [...new Set(trial.calls.map((c) => c.model ?? 'unknown'))],
    costUsd: trial.costUsd,
  };
}

async function main(): Promise<number> {
  const startedAt = new Date().toISOString();
  let apiKey = '';
  try {
    apiKey = readCredential();
    const canary = await runCanary({ probe: anthropicCanaryProbe(apiKey) }, startedAt);
    if (canary !== null) {
      console.log(JSON.stringify(runResultSchema.parse(canary)));
      return 2;
    }
    const evidence: Record<string, unknown>[] = [];
    const run = await runScenarioTrials(
      () => trialOutcome(() => runDigestTrial(apiKey), evidence),
      { repetitions: 1, required: 1 },
    );
    const result = runResultSchema.parse({
      schema: 'self-use-run/1',
      status: runStatus([run.verdict]),
      startedAt,
      scenarios: [{ scenario: 'digest', verdict: run.verdict, repetitions: run.repetitions }],
    });
    console.log(redact(JSON.stringify({ ...result, evidence }), apiKey));
    return run.verdict === 'pass' ? 0 : 1;
  } catch (error) {
    if (error instanceof HarnessInfraError) {
      console.log(JSON.stringify({ status: error.infraClass, message: error.message }));
      return 2;
    }
    console.error(
      redact(error instanceof Error ? (error.stack ?? error.message) : String(error), apiKey),
    );
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
