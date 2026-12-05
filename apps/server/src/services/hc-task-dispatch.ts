import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { build, project, todo } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { type BuildDeps, publishBuild } from './build-core.js';
import {
  type HcOsc7501Status,
  HcRpcError,
  type HcService,
  type HcTaskBinding,
  type HcTerminalInfo,
} from './hc-client.js';
import {
  buildHarnessCommand,
  buildHcTaskEnv,
  ensureCairnGitExclude,
  type HcHarnessKind,
  type HcHarnessSpec,
  validateTerminalName,
} from './hc-harness.js';
import { canTransitionPhase } from './phase.js';
import type { TodoRow } from './todo-read.js';
import { setTodoPhase } from './todos.js';

export function isHcDispatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CAIRN_HC_DISPATCH?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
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
  if (input.gitExclude && input.cwd) {
    ensureCairnGitExclude(input.cwd);
  }

  const harnessSpec: HcHarnessSpec | undefined =
    input.harness && input.initialPrompt && input.initialPrompt.trim() !== ''
      ? { ...input.harness, initialPrompt: input.initialPrompt }
      : input.harness;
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
    reportUrl: input.reportUrl ?? 'http://127.0.0.1:8787/api/hc/report',
    reportToken,
    secrets: input.secrets,
    harnessEnv: harnessCmd?.env,
  });

  const labels: Record<string, string> = {
    ...(input.labels ?? {}),
    cairn_task_id: input.taskId,
    cairn_team_id: input.teamId,
    ...(input.harness ? { cairn_harness: input.harness.kind } : {}),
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
  const terminalTarget = input.machine ? `${input.machine}/${spawned.address}` : spawned.address;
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

export type HcThreadBuildOrigin = { origin: 'user' } | { origin: 'coordinator'; actor: string };

export async function startHcThreadBuild(
  deps: BuildDeps & { hcService: HcService },
  row: TodoRow,
  origin: HcThreadBuildOrigin,
  prompt?: string,
): Promise<{ buildId: string; terminalTarget: string; harness: HcHarnessKind }> {
  const buildId = newRecordId();
  const createdAt = nowMs();
  deps.db.transaction((tx) => {
    tx.insert(build)
      .values({
        id: buildId,
        todoId: row.id,
        withPlan: false,
        prevPhase: row.phase,
        triggerSource: origin.origin === 'user' ? 'user' : 'chief',
        createdAt,
      })
      .run();
    tx.update(todo)
      .set({ latestBuildId: buildId, lastRunAt: createdAt })
      .where(eq(todo.id, row.id))
      .run();
  });
  const storedBuild = deps.db.select().from(build).where(eq(build.id, buildId)).get();
  if (storedBuild) publishBuild(deps, storedBuild);

  const proj = deps.db
    .select({ localPath: project.localPath })
    .from(project)
    .where(eq(project.id, row.projectId))
    .get();
  const cwd = proj?.localPath ?? deps.reposDir ?? process.cwd();
  const gitExclude = existsSync(join(cwd, '.git'));
  const modelSpec = row.routeOverride?.model;
  const harnessKind = hcHarnessFromProvider(modelSpec?.provider);
  const model = modelSpec?.modelId;
  const specText = row.spec.trim() !== '' ? row.spec : row.title;
  const initialPrompt = prompt !== undefined && prompt.trim() !== '' ? prompt : specText;

  const { binding } = await dispatchTaskViaHc(deps, {
    teamId: row.teamId,
    taskId: row.id,
    name: hcTerminalNameForTodo(row.seqNum, buildId),
    cwd,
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
