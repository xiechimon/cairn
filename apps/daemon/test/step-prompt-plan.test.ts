import { join } from 'node:path';
import {
  appendPlanLocationNote,
  type ClaimedStep,
  MEMORY_VERIFY_NOTE,
  PLAN_FILE_NAME,
  WORKER_ASK_USER_TOOL,
} from '@cairn/shared';
import { parseExperimentPolicy, policyDigest } from '@cairn/shared/experiment-policy';
import { describe, expect, it, test } from 'vitest';
import {
  buildTaskPrompt,
  composeWorkerSystemPrompt,
  degradedFreshPrompt,
  freshSessionPrompt,
  planStepPrompt,
  withRunnerPolicy,
} from '../src/step-prompt.js';

const paths = { plansDir: '/state/plans' };
const repo = { cloneUrl: 'https://github.com/octo/alpha.git', baseBranch: 'main' };

function claimed(opts: {
  kind: ClaimedStep['step']['kind'];
  instruction?: string;
  output?: 'info';
  withRepo?: boolean;
  repoKind?: 'hosted' | 'github';
}): ClaimedStep {
  return {
    step: { id: 's1', buildId: 'conv-1', kind: opts.kind, machineId: 'm1', createdAt: 1 },
    conversationId: 'conv-1',
    session: { action: 'new', sessionId: null },
    ...(opts.instruction !== undefined ? { instruction: opts.instruction } : {}),
    todo: {
      id: 't1',
      seqNum: 7,
      title: 'Round the login button',
      spec: 'Use 8px corners.',
      sourceKind: null,
      sourceRef: null,
      ...(opts.output !== undefined ? { output: opts.output } : {}),
    },
    remoteTools: [],
    project: {
      id: 'p1',
      name: 'demo',
      repo:
        opts.withRepo === true
          ? { ...repo, ...(opts.repoKind !== undefined ? { kind: opts.repoKind } : {}) }
          : null,
    },
  } as unknown as ClaimedStep;
}

describe('planStepPrompt', () => {
  test('a chief step sends its instruction unchanged and keeps a writable workspace', () => {
    const plan = planStepPrompt(claimed({ kind: 'chief', instruction: 'hello' }), undefined, paths);
    expect(plan.prompt).toBe('hello');
    expect(plan.isChief).toBe(true);
  });

  test('a plan step points at the plan file', () => {
    const step = claimed({ kind: 'plan' });
    const plan = planStepPrompt(step, undefined, paths);
    expect(plan.prompt).toBe(
      appendPlanLocationNote(buildTaskPrompt(step), join(paths.plansDir, 'conv-1', PLAN_FILE_NAME)),
    );
  });

  test('a repo-bound build gets the work branch note; one without a repo does not', () => {
    const bound = planStepPrompt(claimed({ kind: 'build', withRepo: true }), undefined, paths);
    const unbound = planStepPrompt(claimed({ kind: 'build' }), undefined, paths);
    expect(bound.prompt.length).toBeGreaterThan(unbound.prompt.length);
    expect(bound.prompt.startsWith(unbound.prompt)).toBe(true);
  });

  test('a hosted repo build is told Cairn pushes its branch; a GitHub one is not', () => {
    const hosted = claimed({ kind: 'build', withRepo: true, repoKind: 'hosted' });
    const github = claimed({ kind: 'build', withRepo: true, repoKind: 'github' });
    for (const prompt of [
      planStepPrompt(hosted, undefined, paths).prompt,
      degradedFreshPrompt(hosted, paths.plansDir, 'conv-1'),
    ]) {
      expect(prompt).toContain('do not push');
    }
    for (const prompt of [
      planStepPrompt(github, undefined, paths).prompt,
      degradedFreshPrompt(github, paths.plansDir, 'conv-1'),
    ]) {
      expect(prompt).not.toContain('do not push');
    }
  });

  test('a resume prompt replaces the composed task prompt', () => {
    const plan = planStepPrompt(claimed({ kind: 'review' }), 'resume here', paths);
    expect(plan.prompt).toBe('resume here');
    expect(plan.reviewGate).toBe('confirm');
  });
});

describe('freshSessionPrompt', () => {
  test('resends the degraded fresh prompt', () => {
    const step = claimed({ kind: 'plan' });
    expect(freshSessionPrompt(step, { plansDir: paths.plansDir, convId: 'conv-1' })).toBe(
      degradedFreshPrompt(step, paths.plansDir, 'conv-1'),
    );
  });
});

describe('worker system prompt: policy, memory, and prototype decision gate', () => {
  test('withRunnerPolicy appends bundle text only when configured', () => {
    const base = composeWorkerSystemPrompt('backend agent', []);
    expect(withRunnerPolicy(base, null)).toBe(base);
    expect(withRunnerPolicy(undefined, null)).toBeUndefined();

    const policy = parseExperimentPolicy({
      version: 1,
      runnerAppendix: 'Run the failing test before and after the edit.',
    });
    const loaded = { policy, digest: policyDigest(policy), path: '/tmp/p.json' };
    expect(withRunnerPolicy(base, loaded)).toBe(
      `${base}\n\nRun the failing test before and after the edit.`,
    );
    expect(withRunnerPolicy('', loaded)).toBe('Run the failing test before and after the edit.');
  });

  test('injected worker memory tells the agent to verify it against the repository', () => {
    const prompt = composeWorkerSystemPrompt(null, [{ title: 'MEMORY.md', content: '- fact' }]);
    expect(prompt).toContain(`## 记忆\n${MEMORY_VERIFY_NOTE}\n- MEMORY.md：- fact`);
  });

  it('prototype decision gate guides ask_user only when enabled', () => {
    const gated = composeWorkerSystemPrompt(null, [], { attachments: true, decisionGate: true });
    expect(gated).toContain('delivering the comparison is not completion');
    expect(gated).toContain('call `ask_user` with the visible proposal ids');
    expect(gated).toContain('do not implement or finish before the user answers');

    const ungated = composeWorkerSystemPrompt(null, [], { attachments: true });
    expect(ungated).not.toContain('call `ask_user` with the visible proposal ids');

    expect(WORKER_ASK_USER_TOOL.description).toContain('after delivering prototypes or options');
    expect(WORKER_ASK_USER_TOOL.description).toContain('delivering them is not completion');
    expect(WORKER_ASK_USER_TOOL.description).toContain('Q1-A');
  });
});
