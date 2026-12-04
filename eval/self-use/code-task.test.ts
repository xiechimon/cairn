import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AGENT_TOOL_PUSH } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { workPolicy } from '../../apps/server/src/db/schema.js';
import { ASSIGNED_MODELS, taskCalls } from './classify.js';
import {
  boundedDiff,
  CHECKS,
  type CodeCase,
  type CodeTaskObservation,
  caseOfDay,
  failingTestOutputs,
  gradeCodeTask,
  loadCases,
  MAX_ATTEMPTS,
  prepareProjectRepo,
  recordedToolCalls,
} from './code-task.js';
import { openStack } from './harness.js';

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
  approval: 'not-needed',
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

  it('flags a task the daemon never made a model call for', () => {
    expect(grade({ taskModelCalls: 0 })).toEqual([CHECKS.noTaskModel]);
  });

  it('flags a world where only the Coordinator called the task model and no task ran', () => {
    const world = [1, 2, 3].map(() => ({
      model: ASSIGNED_MODELS.task,
      status: 200,
      origin: 'coordinator' as const,
    }));
    expect(grade({ taskModelCalls: taskCalls(world).length })).toEqual([CHECKS.noTaskModel]);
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

  it('flags an approved task whose merge was queued and landed nothing, whatever phase it ends in', () => {
    const lost = {
      approval: 'requested' as const,
      landedCommits: 0,
      landedPaths: [],
      hiddenTestsPassed: null,
    };
    expect(grade({ ...lost, phase: 'failed' })).toEqual([
      CHECKS.approvalLost,
      CHECKS.noLandedCommit,
    ]);
    expect(grade({ ...lost, phase: 'done' })).toEqual([CHECKS.approvalLost, CHECKS.noLandedCommit]);
  });

  it('says when the owner asked to merge and the Coordinator queued no merge', () => {
    const none = {
      approval: 'not-requested' as const,
      landedCommits: 0,
      landedPaths: [],
      hiddenTestsPassed: null,
    };
    const graded = gradeCodeTask({ ...healthy(), ...none });
    expect(graded.failedChecks).toEqual([CHECKS.noLandedCommit]);
    expect(graded.notes.join(' ')).toContain('queued no merge');
  });

  it('accepts an approved task that landed', () => {
    expect(grade({ approval: 'requested' })).toEqual([]);
  });

  it('reads the Coordinator merge calls with their arguments and results', () => {
    const rows = [
      {
        content: {
          kind: 'toolcall',
          call: { name: 'create_todo', arguments: {}, result: { id: 't' } },
        },
      },
      {
        content: {
          kind: 'toolcall',
          call: {
            name: 'merge_builds',
            arguments: { buildIds: ['b1'] },
            result: { merges: [{ state: 'requested' }] },
          },
        },
      },
      { content: 'plain text' },
    ];
    expect(recordedToolCalls(rows, 'merge_builds')).toEqual([
      {
        name: 'merge_builds',
        arguments: { buildIds: ['b1'] },
        result: { merges: [{ state: 'requested' }] },
        isError: false,
      },
    ]);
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

describe('the isolated stack starts like a real server', () => {
  it('gives the session work policy the default push tool, so a finished task can be pushed and merged', async () => {
    const stack = await openStack({ apiKey: 'unused' });
    try {
      const policy = stack.s.db
        .select()
        .from(workPolicy)
        .where(eq(workPolicy.use, 'session'))
        .get();
      expect(policy?.tools).toContain(AGENT_TOOL_PUSH);
    } finally {
      await stack.close();
    }
  });
});

describe('the evidence a red code-task run keeps', () => {
  it('keeps the landed diff without the key and says when it was cut', () => {
    const diff = `+const key = 'sk-ant-secret-123';\n${'x'.repeat(100)}`;
    const cut = boundedDiff(diff, 'sk-ant-secret-123', 50);
    expect(cut.text).not.toContain('sk-ant-secret-123');
    expect(cut.truncated).toBe(true);
    expect(cut.text).toHaveLength(50);
    expect(cut.totalChars).toBeGreaterThan(50);
    expect(boundedDiff('small', 'k').truncated).toBe(false);
  });

  it('keeps the output of each failing hidden test', () => {
    const output = [
      ' FAIL  a.test.ts > suite > first test',
      'AssertionError: expected false to be true',
      '    384| expect(x).toBe(true)',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯⎯⎯',
      ' FAIL  a.test.ts > suite > second test',
      'AssertionError: expected true to be false',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯⎯⎯',
      ' Test Files  1 failed',
    ].join('\n');
    const blocks = failingTestOutputs(output);
    expect(blocks.map((b) => b.test)).toEqual([
      'a.test.ts > suite > first test',
      'a.test.ts > suite > second test',
    ]);
    expect(blocks[0]?.output).toContain('expect(x).toBe(true)');
    expect(blocks[1]?.output).not.toContain('Test Files');
  });
});
