import { UI_SHARED } from './i18n/ui/shared.js';

export const PHASE_VALUES = [
  'todo',
  'queued',
  'planning',
  'confirm',
  'building',
  'needs_input',
  'review',
  'done',
  'failed',
  'stopped',
  'closed',
] as const;

export type Phase = (typeof PHASE_VALUES)[number];

export const PHASE_SEMANTICS: Readonly<Record<Phase, string>> = {
  todo: UI_SHARED['phase.todo.semantics'].zh,
  queued: UI_SHARED['phase.queued.semantics'].zh,
  planning: UI_SHARED['phase.planning.semantics'].zh,
  confirm: UI_SHARED['phase.confirm.semantics'].zh,
  building: UI_SHARED['phase.building.semantics'].zh,
  needs_input: UI_SHARED['phase.needs_input.semantics'].zh,
  review: UI_SHARED['phase.review.semantics'].zh,
  done: UI_SHARED['phase.done.semantics'].zh,
  failed: UI_SHARED['phase.failed.semantics'].zh,
  stopped: UI_SHARED['phase.stopped.semantics'].zh,
  closed: UI_SHARED['phase.closed.semantics'].zh,
};

export const IN_PROGRESS_PHASES = ['queued', 'planning', 'building'] as const;

export const WAITING_PHASES = ['confirm', 'needs_input', 'review'] as const;

export function isWaitingPhase(phase: string): boolean {
  return (WAITING_PHASES as readonly string[]).includes(phase);
}

export const ENDED_PHASES = ['done', 'stopped', 'closed'] as const;

export function isEndedPhase(phase: string): boolean {
  return (ENDED_PHASES as readonly string[]).includes(phase);
}

export interface TodoStartState {
  phase: string;
  latestBuildId: string | null;
  lastRunAt: number | null;
  hasChanges: boolean;
  hasPlan: boolean;
}

export function isStartedTodo(row: TodoStartState): boolean {
  if ((IN_PROGRESS_PHASES as readonly string[]).includes(row.phase)) return true;
  return row.latestBuildId != null || row.lastRunAt != null || row.hasChanges || row.hasPlan;
}

export function canMoveTodoProject(row: TodoStartState & { sourceKind?: string | null }): boolean {
  return row.phase === 'todo' && !isStartedTodo(row) && row.sourceKind !== 'github-issue';
}

export const ORCHESTRATE_PHASES = ['todo', 'failed'] as const;

export const canOrchestrate = (phase: Phase): boolean =>
  (ORCHESTRATE_PHASES as readonly Phase[]).includes(phase);

export const BOARD_COLUMN_TODO = UI_SHARED['board.column.todo'].zh;
export const BOARD_COLUMN_RUNNING = UI_SHARED['board.column.running'].zh;
export const BOARD_COLUMN_NEEDS_ATTENTION = UI_SHARED['board.column.needs_attention'].zh;
export const BOARD_COLUMN_DONE = UI_SHARED['board.column.done'].zh;

export const BOARD_COLUMNS = [
  BOARD_COLUMN_TODO,
  BOARD_COLUMN_RUNNING,
  BOARD_COLUMN_NEEDS_ATTENTION,
  BOARD_COLUMN_DONE,
] as const;

export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export function boardColumnFor(phase: Phase): BoardColumn | null {
  switch (phase) {
    case 'todo':
      return BOARD_COLUMN_TODO;
    case 'queued':
    case 'planning':
    case 'building':
      return BOARD_COLUMN_RUNNING;
    case 'confirm':
    case 'needs_input':
    case 'review':
    case 'failed':
      return BOARD_COLUMN_NEEDS_ATTENTION;
    case 'done':
    case 'stopped':
    case 'closed':
      return BOARD_COLUMN_DONE;
  }
}

export const BOARD_DROP_PHASES: readonly Phase[] = ['todo', 'building', 'review', 'done'];

export function canBoardDrop(from: Phase, to: Phase): boolean {
  if (from === to) return false;
  if (from === 'closed') {
    return to === 'todo' || to === 'review';
  }
  if (to === 'closed') {
    return boardColumnFor(from) != null && from !== 'done';
  }
  if (!BOARD_DROP_PHASES.includes(to)) return false;
  const src = boardColumnFor(from);
  if (src == null) return false;
  switch (to) {
    case 'todo':
      return src !== BOARD_COLUMN_TODO;
    case 'building':
      return src === BOARD_COLUMN_TODO && canOrchestrate(from);
    case 'review':
      return src === BOARD_COLUMN_DONE && from !== 'stopped';
    case 'done':
      return true;
    default:
      return false;
  }
}
