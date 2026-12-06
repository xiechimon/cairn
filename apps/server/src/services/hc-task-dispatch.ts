import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Phase, RouteOverride, TodoRecord, TriggerSource } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { build, machine, project, schedule, todo } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { createServerLogger } from '../lib/logger.js';
import { type BuildDeps, publishBuild } from './build-core.js';
import { recordEffectKindOutcome } from './external-effects.js';
import {
  type HcMachineInfo,
  type HcOsc7501Status,
  HcRpcError,
  type HcService,
  type HcTaskBinding,
  type HcTerminalInfo,
  type HcWorkerReport,
} from './hc-client.js';
import {
  buildHarnessCommand,
  buildHcTaskEnv,
  ensureCairnGitExclude,
  type HcHarnessKind,
  type HcHarnessSpec,
  validateTerminalName,
} from './hc-harness.js';
import {
  type HcMcpServerEntry,
  type HcSkillBundleItem,
  loadTeamHcBundleInputs,
  MAINTAINED_HC_HARNESSES,
  type MaintainedHcHarness,
  profileEnvForHarness,
  syncHcHarnessBundle,
  validateProfileId,
} from './hc-harness-registry.js';
import {
  HcMachineUnavailableError,
  prepareHcTaskWorkspace,
  selectHcMachine,
} from './hc-machine-scheduler.js';
import { canTransitionPhase } from './phase.js';
import { listSecretsWithEnvValues } from './secrets.js';
import type { TodoRow } from './todo-read.js';
import { childrenOfTodo, getTodo, setTodoPhase } from './todos.js';

export function isHcDispatchEnabled(
  env: NodeJS.ProcessEnv = process.env,
  hcService?: Pick<HcService, 'isAvailable'> | undefined,
): boolean {
  const raw = env.CAIRN_HC_DISPATCH?.trim().toLowerCase();
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  if (env.VITEST !== undefined || env.NODE_ENV === 'test') return false;
  return hcService?.isAvailable() === true;
}

export function hcHarnessFromProvider(provider: string | null | undefined): HcHarnessKind {
  const normalized = provider?.trim().toLowerCase();
  switch (normalized) {
    case 'codex':
    case 'openai':
    case 'openai-codex':
      return 'codex';
    case 'devin':
      return 'devin';
    case 'antigravity':
    case 'agy':
      return 'agy';
    case 'pi':
      return 'pi';
    default:
      return 'claude';
  }
}

export function hcTerminalNameForTodo(seqNum: number, buildId: string): string {
  const prefix = `cairn-t${seqNum}-`;
  const cleanId = buildId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const room = Math.max(1, 32 - prefix.length);
  const name = `${prefix}${cleanId.slice(0, room)}`;
  return validateTerminalName(name.slice(0, 32));
}

export interface DispatchHcTaskInput {
  teamId: string;
  taskId: string;
  name?: string | undefined;
  machine?: string | undefined;
  cwd?: string | undefined;
  command?: string[] | undefined;
  harness?: HcHarnessSpec | undefined;
  initialPrompt?: string | undefined;
  reportUrl?: string | undefined;
  secrets?: Record<string, string> | undefined;
  profileId?: string | undefined;
  mcpServers?: Record<string, HcMcpServerEntry> | undefined;
  skills?: readonly HcSkillBundleItem[] | undefined;
  brief?: string | undefined;
  labels?: Record<string, string> | undefined;
  keep?: boolean | undefined;
  gitExclude?: boolean | undefined;
}

export async function dispatchTaskViaHc(
  deps: BuildDeps & { hcService: HcService },
  input: DispatchHcTaskInput,
): Promise<{ terminal: HcTerminalInfo; binding: HcTaskBinding }> {
  const row = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.id, input.taskId), eq(todo.teamId, input.teamId)))
    .get();
  if (!row) throw notFound(`todo ${input.taskId}`);
  if (input.name !== undefined) validateTerminalName(input.name);
  if (input.machine !== undefined) validateTerminalName(input.machine);
  if (input.gitExclude && input.cwd && !input.machine) {
    ensureCairnGitExclude(input.cwd);
  }

  const maintainedKind = (MAINTAINED_HC_HARNESSES as readonly string[]).includes(
    input.harness?.kind ?? '',
  )
    ? (input.harness?.kind as MaintainedHcHarness)
    : undefined;
  let bundle:
    | {
        mcpConfigPath?: string | undefined;
        briefPath?: string | undefined;
        extraDirs?: string[] | undefined;
      }
    | undefined;
  if (
    maintainedKind !== undefined &&
    typeof deps.hcService.client.writeFile === 'function' &&
    (input.mcpServers !== undefined ||
      (input.skills !== undefined && input.skills.length > 0) ||
      input.brief !== undefined)
  ) {
    try {
      bundle = await syncHcHarnessBundle(deps.hcService.client, {
        kind: maintainedKind,
        cwd: input.cwd ?? '.',
        taskTitle: input.name,
        ...(input.mcpServers !== undefined ? { mcpServers: input.mcpServers } : {}),
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
        ...(input.brief !== undefined ? { brief: input.brief } : {}),
        ...(input.machine !== undefined ? { machine: input.machine } : {}),
      });
    } catch (err: unknown) {
      createServerLogger([], { name: 'hc-dispatch' }).warn(
        { err, machine: input.machine },
        'hc harness bundle sync failed; continuing without synced skills/mcp files',
      );
    }
  }

  const profileId =
    maintainedKind !== undefined && input.profileId !== undefined
      ? validateProfileId(input.profileId)
      : undefined;
  const profileEnv =
    maintainedKind !== undefined && profileId !== undefined
      ? profileEnvForHarness(maintainedKind, profileId)
      : {};

  const harnessSpec: HcHarnessSpec | undefined = input.harness
    ? {
        ...(bundle?.mcpConfigPath !== undefined ? { mcpConfigPath: bundle.mcpConfigPath } : {}),
        ...(bundle?.briefPath !== undefined ? { briefPath: bundle.briefPath } : {}),
        ...(bundle?.extraDirs !== undefined ? { extraDirs: bundle.extraDirs } : {}),
        ...input.harness,
        ...(input.initialPrompt && input.initialPrompt.trim() !== ''
          ? { initialPrompt: input.initialPrompt }
          : {}),
      }
    : undefined;
  const harnessCmd = harnessSpec ? buildHarnessCommand(harnessSpec) : null;
  const argv = input.command ?? harnessCmd?.argv ?? [];
  if (argv.length === 0) {
    throw new HttpError(400, 'either command or harness must be provided');
  }

  const targetHint =
    input.machine && input.name ? `${input.machine}/${input.name}` : (input.name ?? 'pending');
  const reportToken = deps.hcService.mintReportToken({
    teamId: input.teamId,
    taskId: input.taskId,
    terminalTarget: targetHint,
  });
  const env = buildHcTaskEnv({
    taskId: input.taskId,
    reportUrl: input.reportUrl ?? deps.hcService.resolveReportUrl(input.machine),
    reportToken,
    secrets: input.secrets,
    harnessEnv: { ...(harnessCmd?.env ?? {}), ...profileEnv },
  });

  const labels: Record<string, string> = {
    ...(input.labels ?? {}),
    cairn_task_id: input.taskId,
    cairn_team_id: input.teamId,
    ...(input.harness ? { cairn_harness: input.harness.kind } : {}),
    ...(profileId !== undefined ? { cairn_profile: profileId } : {}),
  };

  const spawned = await deps.hcService.client.spawnTerminal({
    name: input.name,
    machine: input.machine,
    cwd: input.cwd,
    argv,
    env: Object.keys(env).length > 0 ? env : undefined,
    labels,
    keep: input.keep ?? true,
  });
  const terminalTarget =
    input.machine && !spawned.address.includes('/')
      ? `${input.machine}/${spawned.address}`
      : spawned.address;
  const binding = deps.hcService.bindTaskTerminal({
    teamId: input.teamId,
    taskId: input.taskId,
    terminalTarget,
    machine: input.machine ?? null,
    harness: input.harness?.kind ?? null,
  });
  deps.hub.publish(input.teamId, () => ({ type: 'hc_task', binding }));

  let currentPhase = row.phase;
  if (canTransitionPhase(currentPhase, 'queued')) {
    const queued = setTodoPhase(deps, input.taskId, 'queued');
    if (queued) currentPhase = queued.phase;
  }
  if (canTransitionPhase(currentPhase, 'building')) {
    setTodoPhase(deps, input.taskId, 'building');
  }

  if (!input.harness && input.initialPrompt !== undefined && input.initialPrompt.trim() !== '') {
    await deps.hcService.client.sendInput(terminalTarget, input.initialPrompt, false);
  }

  return { terminal: spawned, binding };
}

export type HcThreadBuildOrigin =
  | { origin: 'user' }
  | { origin: 'coordinator'; actor: string }
  | { origin: 'schedule'; scheduledBy?: string | null }
  | { origin: 'retry' };

export interface HcScheduleWakeInput {
  id: string;
  expected: number | null;
  at: number;
  next: number | null;
  triggered: boolean;
  cancelConfirmBuildId?: string | undefined;
}

const HC_TRIGGER_SOURCE: Record<HcThreadBuildOrigin['origin'], TriggerSource> = {
  user: 'user',
  coordinator: 'chief',
  schedule: 'schedule',
  retry: 'retry',
};

export function claimScheduleWake(
  deps: { db: Pick<BuildDeps['db'], 'update' | 'select'> },
  wake: HcScheduleWakeInput,
  runId: string,
): typeof build.$inferSelect | null {
  const marked = deps.db
    .update(schedule)
    .set({
      lastRunAt: wake.at,
      lastRunStatus: 'started',
      lastRunError: null,
      retryNotBefore: null,
      lastRunStepId: runId,
      nextRunAt: wake.next,
    })
    .where(
      and(
        eq(schedule.id, wake.id),
        eq(schedule.enabled, true),
        wake.expected === null ? isNull(schedule.nextRunAt) : eq(schedule.nextRunAt, wake.expected),
      ),
    )
    .run().changes;
  if (marked === 0) {
    if (!wake.triggered) {
      throw new HttpError(409, 'Scheduled wake is no longer due');
    }
    const queued = deps.db
      .update(schedule)
      .set({
        lastRunAt: wake.at,
        lastRunStatus: 'started',
        lastRunError: null,
        retryNotBefore: null,
        lastRunStepId: runId,
      })
      .where(and(eq(schedule.id, wake.id), eq(schedule.enabled, true)))
      .run().changes;
    if (queued === 0) throw new HttpError(409, 'Scheduled wake is no longer due');
  }
  if (wake.cancelConfirmBuildId === undefined) return null;
  deps.db
    .update(build)
    .set({ errorMessage: 'Cancelled' })
    .where(eq(build.id, wake.cancelConfirmBuildId))
    .run();
  return deps.db.select().from(build).where(eq(build.id, wake.cancelConfirmBuildId)).get() ?? null;
}

export async function startHcThreadBuild(
  deps: BuildDeps & { hcService: HcService },
  row: TodoRow,
  origin: HcThreadBuildOrigin,
  prompt?: string,
  options?: {
    routeOverride?: RouteOverride | undefined;
    schedule?: HcScheduleWakeInput | undefined;
  },
): Promise<{ buildId: string; terminalTarget: string; harness: HcHarnessKind }> {
  const buildId = newRecordId();
  const createdAt = nowMs();
  const effectiveRoute: RouteOverride | undefined = options?.routeOverride
    ? { ...(row.routeOverride ?? {}), ...options.routeOverride }
    : (row.routeOverride ?? undefined);
  let cancelledConfirmBuild: typeof build.$inferSelect | null = null;
  deps.db.transaction((tx) => {
    if (options?.schedule !== undefined) {
      cancelledConfirmBuild = claimScheduleWake({ db: tx }, options.schedule, buildId);
    }
    tx.insert(build)
      .values({
        id: buildId,
        todoId: row.id,
        withPlan: false,
        prevPhase: row.phase,
        triggerSource: HC_TRIGGER_SOURCE[origin.origin],
        scheduledBy: origin.origin === 'schedule' ? (origin.scheduledBy ?? null) : null,
        createdAt,
      })
      .run();
    tx.update(todo)
      .set({
        latestBuildId: buildId,
        lastRunAt: createdAt,
        ...(options?.routeOverride !== undefined ? { routeOverride: effectiveRoute ?? null } : {}),
      })
      .where(eq(todo.id, row.id))
      .run();
  });
  if (cancelledConfirmBuild !== null) publishBuild(deps, cancelledConfirmBuild);
  const storedBuild = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (storedBuild) publishBuild(deps, storedBuild);

  const proj = deps.db
    .select({ localPath: project.localPath })
    .from(project)
    .where(eq(project.id, row.projectId))
    .get();
  const modelSpec = effectiveRoute?.model;
  const harnessKind = hcHarnessFromProvider(modelSpec?.provider);
  const model = modelSpec?.modelId;
  const specText = row.spec.trim() !== '' ? row.spec : row.title;
  const initialPrompt = prompt !== undefined && prompt.trim() !== '' ? prompt : specText;

  let targetMachine: string | undefined;
  const requestedMachineId = effectiveRoute?.machineId;
  if (requestedMachineId !== undefined && requestedMachineId !== '') {
    try {
      const dbMachine = deps.db
        .select({ name: machine.name })
        .from(machine)
        .where(and(eq(machine.id, requestedMachineId), eq(machine.teamId, row.teamId)))
        .get();
      const hcMachines = await deps.hcService.client.listMachines();
      const selected = selectHcMachine({
        requestedMachine: dbMachine?.name ?? requestedMachineId,
        hcMachines,
        terminals: [],
        policies: Object.fromEntries(
          deps.hcService.listMachinePolicies().map(({ machine: name, policy }) => [name, policy]),
        ),
      });
      if (selected.machine !== undefined) targetMachine = selected.machine;
    } catch (err: unknown) {
      if (err instanceof HcMachineUnavailableError) throw err;
      createServerLogger([], { name: 'hc-dispatch' }).warn(
        { err, requestedMachineId },
        'hc machine lookup failed; falling back to local hc host',
      );
    }
  } else {
    let hcMachines: HcMachineInfo[] = [];
    try {
      hcMachines = await deps.hcService.client.listMachines();
    } catch {}
    if (hcMachines.length > 0) {
      let terminals: HcTerminalInfo[] = [];
      try {
        terminals = await deps.hcService.client.listTerminals(false);
      } catch {}
      const selected = selectHcMachine({
        hcMachines,
        terminals,
        policies: Object.fromEntries(
          deps.hcService.listMachinePolicies().map(({ machine: name, policy }) => [name, policy]),
        ),
      });
      if (selected.machine !== undefined) targetMachine = selected.machine;
    }
  }

  let cwd: string | undefined;
  let gitExclude = false;
  if (targetMachine !== undefined) {
    const policy = deps.hcService.getMachinePolicy(targetMachine);
    cwd = policy?.projectPaths?.[row.projectId] ?? policy?.workspaceRoot;
  } else {
    cwd = proj?.localPath ?? deps.reposDir ?? process.cwd();
    gitExclude = existsSync(join(cwd, '.git'));
  }
  if (
    targetMachine !== undefined &&
    cwd !== undefined &&
    typeof deps.hcService.client.execCommand === 'function'
  ) {
    try {
      const prepared = await prepareHcTaskWorkspace(deps.hcService.client, {
        machine: targetMachine,
        repoPath: cwd,
        taskSlug: `t${row.seqNum}-${buildId.slice(0, 8)}`,
      });
      cwd = prepared.cwd;
    } catch (err: unknown) {
      createServerLogger([], { name: 'hc-dispatch' }).warn(
        { err, machine: targetMachine },
        'hc workspace preparation failed; dispatching into the repo path directly',
      );
    }
  }

  let secrets: Record<string, string> | undefined;
  if (deps.box !== undefined) {
    const entries = listSecretsWithEnvValues({ db: deps.db, box: deps.box }, row.teamId).filter(
      (entry) =>
        entry.kind === 'env' &&
        entry.value !== undefined &&
        (entry.projectId === null || entry.projectId === row.projectId),
    );
    const collected: Record<string, string> = {};
    for (const entry of entries) {
      if (entry.projectId === null && entry.value !== undefined)
        collected[entry.name] = entry.value;
    }
    for (const entry of entries) {
      if (entry.projectId !== null && entry.value !== undefined)
        collected[entry.name] = entry.value;
    }
    if (Object.keys(collected).length > 0) secrets = collected;
  }

  const bundleInputs = loadTeamHcBundleInputs(deps, row.teamId);
  const { binding } = await dispatchTaskViaHc(deps, {
    teamId: row.teamId,
    taskId: row.id,
    name: hcTerminalNameForTodo(row.seqNum, buildId),
    ...(targetMachine !== undefined ? { machine: targetMachine } : {}),
    ...(secrets !== undefined ? { secrets } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(effectiveRoute?.profileId !== undefined ? { profileId: effectiveRoute.profileId } : {}),
    ...(bundleInputs.skills.length > 0 ? { skills: bundleInputs.skills } : {}),
    ...(Object.keys(bundleInputs.mcpServers).length > 0
      ? { mcpServers: bundleInputs.mcpServers }
      : {}),
    brief: specText,
    harness: {
      kind: harnessKind,
      ...(model !== undefined && model !== '' ? { model } : {}),
    },
    initialPrompt,
    keep: true,
    gitExclude,
  });

  return { buildId, terminalTarget: binding.terminalTarget, harness: harnessKind };
}

export function applyHcWorkerReport(deps: BuildDeps, report: HcWorkerReport): TodoRecord | null {
  const row = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.id, report.taskId), eq(todo.teamId, report.teamId)))
    .get();
  if (!row || row.archivedAt !== null) return null;

  if (row.latestBuildId !== null) {
    deps.db
      .update(build)
      .set({
        reportLine: report.summary.slice(0, 500),
        ...(report.prUrl !== undefined ? { prUrl: report.prUrl } : {}),
        ...(report.status === 'failed' ? { errorMessage: report.summary.slice(0, 2000) } : {}),
      })
      .where(eq(build.id, row.latestBuildId))
      .run();
    const updatedBuild = deps.db.select().from(build).where(eq(build.id, row.latestBuildId)).get();
    if (updatedBuild) publishBuild(deps, updatedBuild);
  }

  let nextPhase: Phase | null = null;
  if (report.status === 'done' && canTransitionPhase(row.phase, 'done')) {
    nextPhase = 'done';
  } else if (report.status === 'ask' && canTransitionPhase(row.phase, 'needs_input')) {
    nextPhase = 'needs_input';
  } else if (report.status === 'failed' && canTransitionPhase(row.phase, 'failed')) {
    nextPhase = 'failed';
  } else if (
    report.status === 'progress' &&
    (row.phase === 'queued' || row.phase === 'needs_input') &&
    canTransitionPhase(row.phase, 'building')
  ) {
    nextPhase = 'building';
  }

  if (nextPhase === null) return getTodo(deps, report.taskId);
  try {
    return setTodoPhase(deps, report.taskId, nextPhase);
  } catch (err: unknown) {
    createServerLogger([], { name: 'hc-report' }).warn(
      { err, taskId: report.taskId, from: row.phase, to: nextPhase },
      'failed to apply hc report phase transition',
    );
    return getTodo(deps, report.taskId);
  }
}

function terminalStatusState(
  term: HcTerminalInfo,
  fallback: HcOsc7501Status | null,
): string | null {
  if (term.status && typeof term.status === 'object') {
    return typeof term.status.state === 'string' ? term.status.state : null;
  }
  if (typeof term.status === 'string') return term.status;
  return fallback?.state ?? null;
}

export async function messageHcTask(
  deps: BuildDeps & { hcService: HcService },
  input: { teamId: string; taskId: string; text: string; force?: boolean | undefined },
): Promise<{ binding: HcTaskBinding; sent: true } | null> {
  const binding = deps.hcService.getTaskBinding(input.teamId, input.taskId);
  if (!binding) return null;

  const term = await deps.hcService.client.getTerminal(binding.terminalTarget);
  if (term.state === 'finished') {
    throw new HttpError(409, 'hc terminal has already finished');
  }
  if (terminalStatusState(term, binding.oscStatus) === 'blocked' && input.force !== true) {
    throw new HttpError(409, 'hc terminal is blocked waiting for user input');
  }

  await deps.hcService.client.sendInput(binding.terminalTarget, input.text, input.force ?? false);

  const row = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.id, input.taskId), eq(todo.teamId, input.teamId)))
    .get();
  if (row) {
    if (row.phase === 'needs_input') {
      setTodoPhase(deps, input.taskId, 'building');
    } else if (row.phase === 'done') {
      const queued = setTodoPhase(deps, input.taskId, 'queued');
      if (queued && canTransitionPhase(queued.phase, 'building')) {
        setTodoPhase(deps, input.taskId, 'building');
      }
    }
  }

  return { binding, sent: true };
}

export function isHcTerminalGoneError(err: unknown): boolean {
  if (
    err instanceof HttpError &&
    err.status === 409 &&
    err.message === 'hc terminal has already finished'
  ) {
    return true;
  }
  return err instanceof HcRpcError && err.kind === 'not_found';
}

export async function dispatchSplitChildrenViaHc(
  deps: BuildDeps & { hcService: HcService },
  parentId: string,
): Promise<number> {
  let dispatched = 0;
  for (const child of childrenOfTodo(deps.db, parentId).filter((c) => c.phase === 'todo')) {
    try {
      await startHcThreadBuild(deps, child, { origin: 'coordinator', actor: 'Coordinator' });
      recordEffectKindOutcome(deps.db, 'split-child-dispatch', true);
      dispatched += 1;
    } catch (error) {
      const failures = recordEffectKindOutcome(deps.db, 'split-child-dispatch', false);
      console.warn('Split child not dispatched', {
        kind: 'split-child-dispatch',
        parentId,
        childId: child.id,
        failures,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return dispatched;
}

export async function stopHcTask(
  deps: BuildDeps & { hcService: HcService },
  input: { teamId: string; taskId: string },
): Promise<boolean> {
  const binding = deps.hcService.getTaskBinding(input.teamId, input.taskId);
  if (!binding) return false;
  try {
    await deps.hcService.client.killTerminal(binding.terminalTarget);
  } catch (err: unknown) {
    if (!(err instanceof HcRpcError && err.kind === 'not_found')) {
      throw err;
    }
  }
  const updated = deps.hcService.applyTerminalEvent({
    teamId: input.teamId,
    event: { type: 'finished', terminal: binding.terminalTarget, raw: {} },
  });
  if (updated) {
    deps.hub.publish(input.teamId, () => ({ type: 'hc_task', binding: updated }));
  }
  return true;
}
