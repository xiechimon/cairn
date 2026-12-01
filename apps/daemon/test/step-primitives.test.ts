import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BoundGitCredentials,
  PLAN_FILE_NAME,
  type ProviderConfig,
  type VerifyVerdict,
} from '@cairn/shared';
import { describe, expect, it, test, vi } from 'vitest';
import type { MachineApi } from '../src/machine-client.js';
import { stepGitRunner } from '../src/step-git-tools.js';
import { readDeliveredPlan, requireUploadedEvidence } from '../src/step-outputs.js';
import { createStepPhases } from '../src/step-phases.js';
import { boundedChangesDiff, stepProbeHeads } from '../src/step-pr-probe.js';
import { resolveStepProvider } from '../src/step-provider.js';
import { createStepReporters } from '../src/step-reporters.js';
import { testTempDir } from './test-temp-dir.js';

describe('stepGitRunner and stepProbeHeads / boundedChangesDiff', () => {
  it('stepGitRunner runs on machine credentials when the step has none', async () => {
    const seen: Array<BoundGitCredentials | null> = [];
    const run = stepGitRunner({
      credential: null,
      allowMachineFallback: true,
      log: () => {},
    });
    expect(await run(async (credential) => void seen.push(credential))).toBe('machine');
    expect(seen).toEqual([null]);
  });

  it('stepProbeHeads orders work, drift, and up to three artifact branches', () => {
    expect(stepProbeHeads('work', 'drift', ['work', 'a', 'b'])).toEqual(['work', 'drift', 'a']);
    expect(stepProbeHeads('work', null, ['a', 'a', 'b', 'c'])).toEqual(['work', 'a', 'b']);
  });

  it('boundedChangesDiff logs failures as null and returns small diffs unchanged', async () => {
    const logs: string[] = [];
    const diff = await boundedChangesDiff(
      async () => {
        throw new Error('no base');
      },
      '/tmp',
      'main',
      (m) => logs.push(m),
    );
    expect(diff).toBeNull();
    expect(logs).toEqual(['changes diff failed: no base']);
    expect(
      await boundedChangesDiff(
        async () => 'diff',
        '/tmp',
        'main',
        () => {},
      ),
    ).toBe('diff');
  });
});

describe('resolveStepProvider', () => {
  const credential = {
    kind: 'api_key',
    providerId: 'team-anthropic',
    label: 'Team',
  } as ProviderConfig;

  test('resolves backend runtime, pushed credential, api-key fallback, and missing provider', () => {
    expect(resolveStepProvider('claude-code', credential)).toEqual({
      runtimeId: 'claude-code',
      provider: { kind: 'api_key', providerId: 'claude-code' },
    });
    expect(resolveStepProvider('anthropic', credential)).toEqual({
      runtimeId: null,
      provider: credential,
    });
    expect(resolveStepProvider('openai', null)).toEqual({
      runtimeId: null,
      provider: { kind: 'api_key', providerId: 'openai' },
    });
    expect(resolveStepProvider(null, null)).toEqual({ runtimeId: null, provider: null });
    expect(resolveStepProvider(undefined, null)).toEqual({ runtimeId: null, provider: null });
  });
});

describe('createStepPhases', () => {
  test('reports prepare, session open, prompt size, thinking and text once, or - without text', () => {
    let now = 1_000;
    const lines: string[] = [];
    const phases = createStepPhases({
      stepId: 'step-1',
      modelKey: 'doubao/deepseek',
      startedAt: 400,
      now: () => now,
      log: (line) => lines.push(line),
    });
    now = 1_400;
    phases.markPrepareEnd();
    now = 1_450;
    phases.markOpenStart();
    phases.setPromptChars(12_345);
    now = 6_450;
    phases.markOpenEnd();
    now = 6_900;
    phases.markEvent();
    now = 7_400;
    phases.markThinking();
    now = 11_400;
    phases.markText();
    phases.flush();
    phases.flush();
    expect(lines).toEqual([
      'phase step=step-1 model=doubao/deepseek startedAt=400 prepareMs=1000 openMs=5000 promptChars=12345 firstEventMs=6500 firstThinkingMs=7000 firstTextMs=11000',
    ]);

    let now2 = 500;
    const lines2: string[] = [];
    const noText = createStepPhases({
      stepId: 'step-2',
      modelKey: 'doubao/deepseek',
      startedAt: 500,
      now: () => now2,
      log: (line) => lines2.push(line),
    });
    noText.markPrepareEnd();
    now2 = 600;
    noText.markOpenStart();
    now2 = 700;
    noText.markOpenEnd();
    now2 = 800;
    noText.markEvent();
    noText.flush();
    noText.flush();
    expect(lines2).toHaveLength(1);
    expect(lines2[0]).toContain('firstTextMs=-');
    expect(lines2[0]).toContain('openMs=100');
  });
});

describe('readDeliveredPlan and requireUploadedEvidence', () => {
  test('readDeliveredPlan prefers conversation plan, refuses blank conversation plan, falls back to worktree', () => {
    const root1 = testTempDir('cairn-step-outputs-plan-');
    const plansDir1 = join(root1, 'plans');
    const cwd1 = join(root1, 'wt');
    mkdirSync(join(plansDir1, 'conv'), { recursive: true });
    mkdirSync(cwd1, { recursive: true });
    writeFileSync(join(plansDir1, 'conv', PLAN_FILE_NAME), 'conversation plan', 'utf8');
    writeFileSync(join(cwd1, PLAN_FILE_NAME), 'worktree plan', 'utf8');
    expect(readDeliveredPlan(plansDir1, 'conv', cwd1)).toBe('conversation plan');

    const root2 = testTempDir('cairn-step-outputs-plan-');
    const plansDir2 = join(root2, 'plans');
    const cwd2 = join(root2, 'wt');
    mkdirSync(join(plansDir2, 'conv'), { recursive: true });
    mkdirSync(cwd2, { recursive: true });
    writeFileSync(join(plansDir2, 'conv', PLAN_FILE_NAME), ' ', 'utf8');
    writeFileSync(join(cwd2, PLAN_FILE_NAME), 'worktree plan', 'utf8');
    expect(readDeliveredPlan(plansDir2, 'conv', cwd2)).toBeNull();

    const root3 = testTempDir('cairn-step-outputs-plan-');
    const cwd3 = join(root3, 'wt');
    mkdirSync(cwd3, { recursive: true });
    writeFileSync(join(cwd3, PLAN_FILE_NAME), 'worktree plan', 'utf8');
    expect(readDeliveredPlan(join(root3, 'plans'), 'conv', cwd3)).toBe('worktree plan');
  });

  test('requireUploadedEvidence enforces non-empty uploaded evidence on passing verdicts', () => {
    const passed: VerifyVerdict = {
      passed: true,
      conclusion: 'ok',
      evidence: [{ path: 'shots/a.png', note: 'a' }],
    };
    expect(requireUploadedEvidence(passed, new Set(['/wt/shots/a.png']), '/wt')).toBe(passed);
    const missing = requireUploadedEvidence(passed, new Set(), '/wt');
    expect(missing.passed).toBe(false);
    expect(missing.conclusion).toContain('Attachment evidence is missing');
    expect(requireUploadedEvidence({ ...passed, evidence: [] }, new Set(), '/wt').passed).toBe(
      false,
    );
    const failed = { ...passed, passed: false };
    expect(requireUploadedEvidence(failed, new Set(), '/wt')).toBe(failed);
  });
});

describe('createStepReporters', () => {
  function fakeClient(activity: MachineApi['activity'], agentTodo: MachineApi['agentTodo']) {
    return { activity, agentTodo } as unknown as MachineApi;
  }

  it('reports preparing phase, uses latest client, and suppresses repeat relay logs', async () => {
    const activity = vi.fn(async () => {});
    createStepReporters({
      stepId: 's1',
      client: () => fakeClient(activity, undefined),
      log: () => {},
      now: () => 0,
    });
    expect(activity).toHaveBeenCalledWith('s1', expect.objectContaining({ phase: 'preparing' }));

    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    let client = fakeClient(first, first);
    const { agentTodo } = createStepReporters({
      stepId: 's1',
      client: () => client,
      log: () => {},
      now: () => 0,
    });
    client = fakeClient(second, second);
    agentTodo.report([{ text: 'a', state: 'todo' }]);
    expect(second).toHaveBeenCalledWith('s1', { items: [{ text: 'a', state: 'todo' }] });

    let t = 0;
    const lines: string[] = [];
    const failingActivity = vi.fn(async () => {
      throw new Error('down');
    });
    const reporters = createStepReporters({
      stepId: 's1',
      client: () => fakeClient(failingActivity, undefined),
      log: (line) => lines.push(line),
      now: () => t,
    });
    t = 10_000;
    reporters.activity.setPhase('thinking');
    await new Promise((resolve) => setImmediate(resolve));
    expect(failingActivity.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(lines).toEqual(['activity relay failed (suppressed until next step): down']);
  });
});
