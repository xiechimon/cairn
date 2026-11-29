import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { EXAM } from '../exam/index.js';
import {
  CONFIRMATION_PAIRS,
  type CommandRunner,
  confirmationDraw,
  EXAM_POOLS,
  type Exam,
  type ExamFamily,
  examDigest,
  examFamily,
  examFromFamilies,
  familyDigest,
  hiddenTestSource,
  materializeCase,
  preregisteredPower,
  staticIssues,
  validateExam,
} from './exam.js';

function family(overrides: Partial<ExamFamily> = {}): ExamFamily {
  const base: ExamFamily = {
    id: 'fixture',
    pool: 'dev',
    surface: 'strings',
    difficulty: 'easy',
    request: 'The label comes out with capitals; it should be lowercase.',
    module: {
      path: 'src/fixture.mjs',
      exportName: 'label',
      parent: 'export const label = (s) => s;\n',
      fixed: 'export const label = (s) => s.toLowerCase();\n',
    },
    behaviour: [{ call: "('A')", expected: "'a'", equality: 'strict', full: false }],
    preserve: [{ call: "('a')", expected: "'a'", equality: 'strict', full: false }],
    async: false,
  };
  return { ...base, ...overrides };
}

/** A runner that decides every family by the source it is given, without spawning node. */
const scriptedRunner: CommandRunner = async (command, cwd) => {
  const tree = cwd.endsWith('/fixed') ? 'fixed' : 'parent';
  if (command.includes('behaviour')) return { status: tree === 'fixed' ? 0 : 1, output: '' };
  return { status: 0, output: '' };
};

describe('bench exam', () => {
  test('the frozen exam is 100 offline families with balanced pools and a powered confirmation', async () => {
    expect(EXAM.families).toHaveLength(100);
    for (const [pool, wanted] of Object.entries(EXAM_POOLS)) {
      expect(EXAM.families.filter((f) => f.pool === pool)).toHaveLength(wanted);
    }
    expect(staticIssues(EXAM)).toEqual([]);
    expect(EXAM.preregistration.confirmationPairs).toBe(CONFIRMATION_PAIRS);
    expect(preregisteredPower(EXAM)).toBeGreaterThanOrEqual(0.8);
    const report = await validateExam(EXAM);
    expect(report.issues).toEqual([]);
    expect(report.runs).toHaveLength(100);
    for (const run of report.runs) {
      expect(run).toMatchObject({
        baseline: true,
        noOp: true,
        oracle: true,
        preserveOnParent: true,
      });
    }
  }, 300_000);

  test('a duplicate family body is rejected even under a different id', () => {
    const first = family({ id: 'first', module: { ...family().module, path: 'src/first.mjs' } });
    const second = family({ id: 'second', module: { ...family().module, path: 'src/second.mjs' } });
    const issues = staticIssues(
      examFromFamilies([
        first,
        second,
        ...Array.from({ length: 50 }, (_, i) =>
          family({
            id: `filler-${i}`,
            module: {
              ...family().module,
              path: `src/filler-${i}.mjs`,
              fixed: `export const label = (s) => s + ${i};\n`,
            },
          }),
        ),
      ]),
    );
    expect(
      issues.some((i) => i.familyId === 'second' && i.issue.includes('duplicate family body')),
    ).toBe(true);
  });

  test('a test that reaches a third-party package or the network is rejected before a start', () => {
    const networked = family({
      id: 'networked',
      module: {
        ...family().module,
        fixed: "import http from 'node:http';\nexport const label = (s) => http.get(s);\n",
      },
    });
    const issues = staticIssues(examFromFamilies([networked]));
    expect(issues.some((i) => i.issue.includes('offline'))).toBe(true);
  });

  test('a request that names a tool instead of the goal is rejected', () => {
    const toolish = family({
      id: 'toolish',
      request: 'Use create_todo to file the capital letter problem.',
    });
    const issues = staticIssues(examFromFamilies([toolish]));
    expect(issues.some((i) => i.issue.includes('names a tool'))).toBe(true);
  });

  test('an oracle that does not fix the reported behaviour is a validation failure', async () => {
    const broken = family({ id: 'broken-oracle' });
    const runner: CommandRunner = async (command, cwd) => {
      if (cwd.endsWith('/fixed') && command.includes('behaviour'))
        return { status: 1, output: 'red' };
      return scriptedRunner(command, cwd);
    };
    const report = await validateExam(examFromFamilies([broken]), runner);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.issue === 'oracle is not green')).toBe(true);
  });

  test('a family whose hidden test passes on its parent is not an exam case', async () => {
    const soft = family({ id: 'already-green' });
    const runner: CommandRunner = async () => ({ status: 0, output: '' });
    const report = await validateExam(examFromFamilies([soft]), runner);
    expect(report.issues.some((i) => i.issue === 'baseline is not red')).toBe(true);
    expect(report.issues.some((i) => i.issue === 'no-op patch is not red')).toBe(true);
  });

  test('the hidden test never lives in the agent tree, and the parent commit stays red', async () => {
    const chosen = EXAM.families.filter((f) => f.pool === 'dev').slice(0, 2);
    for (const item of chosen) {
      const materialized = materializeCase(item);
      try {
        const tree = execFileSync(
          'git',
          ['ls-tree', '-r', '--name-only', materialized.task.source.parentCommit],
          { cwd: materialized.repoRoot, encoding: 'utf8' },
        );
        expect(tree).not.toContain(`test/${item.id}.test.mjs`);
        expect(tree).toContain(item.module.path);
        execFileSync('git', ['checkout', '-q', materialized.task.source.parentCommit], {
          cwd: materialized.repoRoot,
        });
        const spec = hiddenTestSource(item, 'behaviour');
        writeFileSync(join(materialized.repoRoot, 'test', 'hidden.test.mjs'), spec);
        let status = 0;
        try {
          execFileSync('node', ['--test', 'test/hidden.test.mjs'], {
            cwd: materialized.repoRoot,
            stdio: 'ignore',
          });
        } catch (error) {
          status = (error as { status?: number }).status ?? 1;
        }
        expect(status).not.toBe(0);
      } finally {
        rmSync(materialized.repoRoot, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('the confirmation draw is fixed, rotated by round and never includes holdout families', () => {
    const rounds = [0, 1, 2];
    const seen = rounds.map((round) => confirmationDraw(EXAM, round).map((f) => f.id));
    for (const ids of seen) {
      expect(ids).toHaveLength(CONFIRMATION_PAIRS);
      expect(new Set(ids)).toHaveLength(CONFIRMATION_PAIRS);
      const families = ids.map((id) => EXAM.families.find((f) => f.id === id));
      expect(families.every((f) => f?.pool === 'dev')).toBe(true);
    }
    expect(seen[0]).not.toEqual(seen[1]);
    expect(seen[0]).toEqual(confirmationDraw(EXAM, 0).map((f) => f.id));
  });

  test('the exam digest binds every family body and the preregistration', () => {
    const digest = examDigest(EXAM);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const mutated = examFromFamilies(
      EXAM.families.map((f) =>
        f.pool === 'dev'
          ? { ...f, module: { ...f.module, fixed: `${f.module.fixed}\n// drift` } }
          : f,
      ),
    );
    expect(examDigest(mutated)).not.toBe(digest);
    expect(familyDigest(EXAM.families[0]!)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('the frozen manifest matches the exam digest and the power preregistration', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../exam/manifest.json', import.meta.url), 'utf8'),
    ) as { digest: string; families: number; power: number; pools: Record<string, number> };
    expect(manifest.families).toBe(100);
    expect(manifest.digest).toBe(examDigest(EXAM));
    expect(manifest.power).toBeCloseTo(preregisteredPower(EXAM), 10);
    expect(manifest.pools).toEqual(EXAM_POOLS);
  });

  test('the schema refuses unknown fields, so a family cannot smuggle extra state', () => {
    expect(() => examFamily.parse({ ...family(), network: 'https://example.com' })).toThrow();
  });
});
