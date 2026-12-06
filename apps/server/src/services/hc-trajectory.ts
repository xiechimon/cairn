import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { todo } from '../db/schema.js';
import type { HcOsc7501Status, HcTaskBinding, HcTerminalInfo } from './hc-client.js';

export interface HcTrajectoryEntry {
  terminalTarget: string;
  machine: string;
  taskId: string | null;
  taskTitle: string | null;
  harness: string | null;
  profileId: string | null;
  state: 'live' | 'finished';
  oscState: string | null;
  oscMessage: string | null;
  turn: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
}

const TRAJECTORY_CAP = 50;

function numericField(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function oscOf(
  status: HcTerminalInfo['status'],
  binding: HcTaskBinding | undefined,
): HcOsc7501Status | null {
  if (typeof status === 'object' && status !== null) return status;
  if (typeof status === 'string' && status !== '') return { state: status };
  return binding?.oscStatus ?? null;
}

export function buildHcTrajectory(input: {
  db: Db;
  teamId: string;
  terminals: readonly HcTerminalInfo[];
  bindings: readonly HcTaskBinding[];
  now?: number;
}): HcTrajectoryEntry[] {
  const { db, teamId, terminals, bindings } = input;
  const now = input.now ?? Date.now();
  const byTarget = new Map<string, HcTaskBinding>();
  for (const binding of bindings) {
    if (binding.teamId !== teamId) continue;
    byTarget.set(binding.terminalTarget, binding);
    const short = binding.terminalTarget.split('/').at(-1) ?? binding.terminalTarget;
    if (!byTarget.has(short)) byTarget.set(short, binding);
  }

  const entries: HcTrajectoryEntry[] = [];
  for (const terminal of terminals) {
    const labels = terminal.labels ?? {};
    const binding =
      byTarget.get(terminal.address) ??
      byTarget.get(terminal.address.split('/').at(-1) ?? terminal.address);
    if (labels.cairn_team_id !== teamId && binding === undefined) continue;

    const raw = terminal as unknown as Record<string, unknown>;
    const startedAt =
      numericField(raw.startedAt) ??
      numericField(raw.started_at) ??
      numericField(raw.createdAt) ??
      numericField(raw.created_at) ??
      binding?.updatedAt ??
      null;
    const finishedAt =
      numericField(raw.finishedAt) ??
      numericField(raw.finished_at) ??
      numericField(raw.endedAt) ??
      numericField(raw.ended_at) ??
      null;
    const state: HcTrajectoryEntry['state'] = terminal.state === 'live' ? 'live' : 'finished';
    const osc = oscOf(terminal.status, binding);
    const taskId =
      binding?.taskId ?? (typeof labels.cairn_task_id === 'string' ? labels.cairn_task_id : null);
    const taskTitle =
      taskId !== null
        ? (db.select({ title: todo.title }).from(todo).where(eq(todo.id, taskId)).get()?.title ??
          null)
        : null;
    const end = finishedAt ?? (state === 'live' ? now : startedAt);
    entries.push({
      terminalTarget: terminal.address,
      machine: terminal.address.includes('/')
        ? (terminal.address.split('/')[0] ?? 'local')
        : (binding?.machine ?? 'local'),
      taskId,
      taskTitle,
      harness:
        binding?.harness ??
        (typeof labels.cairn_harness === 'string' ? labels.cairn_harness : null),
      profileId: typeof labels.cairn_profile === 'string' ? labels.cairn_profile : null,
      state,
      oscState: osc?.state ?? null,
      oscMessage: osc?.msg ?? null,
      turn: terminal.turn ?? 0,
      startedAt,
      finishedAt,
      durationMs: startedAt !== null && end !== null ? Math.max(0, end - startedAt) : null,
    });
  }

  entries.sort((a, b) => {
    if (a.state !== b.state) return a.state === 'live' ? -1 : 1;
    return (b.startedAt ?? 0) - (a.startedAt ?? 0);
  });
  return entries.slice(0, TRAJECTORY_CAP);
}
