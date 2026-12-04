import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHECKS,
  type CodeCase,
  type CodeTaskObservation,
  caseOfDay,
  gradeCodeTask,
  loadCases,
  MAX_ATTEMPTS,
  prepareProjectRepo,
} from './code-task.js';

const healthy = (): CodeTaskObservation => ({
  todoInProject: true,
  createdByToolCall: true,
  taskModelCalls: 12,
  phase: 'done',
  attempts: 1,
  sameCauseFailures: 0,
  landedCommits: 1,
  landedPaths: ['apps/server/src/services/schedules.ts'],
  hiddenTestsPassed: true,
  hiddenTests: ['apps/server/test/chief-schedule.test.ts'],
  failedSteps: 0,
});

function grade(overrides: Partial<CodeTaskObservation>): string[] {
  return gradeCodeTask({ ...healthy(), ...overrides }).failedChecks;
}

describe('the code task grader is green on a landed fix that passes the hidden files', () => {
  it('passes a healthy run', () => {
    expect(gradeCodeTask(healthy())).toEqual({ failedChecks: [], notes: [] });
  });

  it('accepts up to the attempt limit', () => {
    expect(grade({ attempts: MAX_ATTEMPTS, sameCauseFailures: MAX_ATTEMPTS })).toEqual([]);
  });
});

describe('each way the task can go wrong is red with its own code', () => {
  it('flags no task at all, and a task the Coordinator did not create through its tool', () => {
    expect(
      grade({
        todoInProject: false,
        phase: null,
        landedCommits: 0,
        landedPaths: [],
        hiddenTestsPassed: null,
        taskModelCalls: 0,
      }),
    ).toEqual([CHECKS.noTask, CHECKS.noLandedCommit]);
    expect(grade({ createdByToolCall: false })).toEqual([CHECKS.taskNotFromCoordinator]);
  });

  it('flags a task that never called the assigned task model', () => {
    expect(grade({ taskModelCalls: 0 })).toEqual([CHECKS.noTaskModel]);
  });

  it('flags a task that did not reach done, and one that landed nothing', () => {
    expect(grade({ phase: 'failed' })).toEqual([CHECKS.taskNotDone]);
    expect(grade({ landedCommits: 0, landedPaths: [], hiddenTestsPassed: null })).toEqual([
      CHECKS.noLandedCommit,
    ]);
  });

  it('flags more attempts than the limit and one cause retried more than the limit', () => {
    expect(grade({ attempts: MAX_ATTEMPTS + 1 })).toEqual([CHECKS.retryStorm]);
    expect(grade({ sameCauseFailures: MAX_ATTEMPTS + 1 })).toEqual([CHECKS.retryStorm]);
  });

  it('flags hidden regression files that fail on the landed result', () => {
    expect(grade({ hiddenTestsPassed: false })).toEqual([CHECKS.hiddenTestsFail]);
  });

  it('flags an edit of the hidden files and of the files the scorer protects', () => {
    expect(grade({ landedPaths: ['apps/server/test/chief-schedule.test.ts'] })).toEqual([
      CHECKS.protectedEdit,
    ]);
    expect(grade({ landedPaths: ['package.json'] })).toEqual([CHECKS.protectedEdit]);
    expect(grade({ landedPaths: ['eval/self-use/cases.json'] })).toEqual([CHECKS.protectedEdit]);
    expect(grade({ landedPaths: ['apps/server/test/other.test.ts'] })).toEqual([]);
  });

  it('flags a Coordinator turn that ended failed', () => {
    expect(grade({ failedSteps: 1 })).toEqual([CHECKS.turnFailed]);
  });
});

describe('the case pool', () => {
  const cases = loadCases();

  it('holds three admitted cases of at least 30 production lines with symptom-only requests', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const c of cases) {
      expect(c.productionLines, c.id).toBeGreaterThanOrEqual(30);
      expect(c.admission, `${c.id} must be admitted: parent red, fix green`).not.toBeNull();
      expect(c.request, c.id).not.toMatch(/\.(ts|tsx|json)\b|apps\/|packages\//);
    }
  });

  it('rotates by day number, so one day always runs the same case', () => {
    const day = 86_400_000;
    const picked = [0, 1, 2, 3].map((n) => caseOfDay(cases, n * day).id);
    expect(picked.slice(0, 3)).toEqual(cases.slice(0, 3).map((c) => c.id));
    expect(picked[3]).toBe(picked[0]);
    expect(caseOfDay(cases, 5 * day + 1000).id).toBe(caseOfDay(cases, 5 * day + 80_000_000).id);
  });
});

describe('the task project', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  it('is the parent tree as one commit on main, without the files that say how it is judged', () => {
    root = mkdtempSync(join(tmpdir(), 'code-task-repo-'));
    const source = join(root, 'source');
    mkdirSync(source);
    git(source, 'init', '-q', '-b', 'main');
    for (const [path, text] of Object.entries({
      'src/a.ts': 'export const a = 1;\n',
      'eval/self-use/cases.json': '{}',
      'AGENTS.md': 'rules',
      'CLAUDE.md': 'rules',
      '.claude/skills/x.md': 'skill',
    })) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), text);
    }
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-qm', 'parent');
    const parent = git(source, 'rev-parse', 'HEAD');
    const c = { parentCommit: parent } as CodeCase;
    const dest = join(root, 'project');
    const baseline = prepareProjectRepo(source, c, dest);
    expect(git(dest, 'rev-parse', 'main')).toBe(baseline);
    expect(git(dest, 'rev-list', '--count', 'main')).toBe('1');
    expect(git(dest, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(dest, 'src/a.ts'))).toBe(true);
    for (const gone of ['eval', 'AGENTS.md', 'CLAUDE.md', '.claude'])
      expect(existsSync(join(dest, gone)), gone).toBe(false);
  });
});
