import { describe, expect, test } from 'vitest';
import { compareBehaviorRuns } from './compare.js';
import { gradeBehaviorTrial, summarizeBehaviorRun } from './grader.js';
import {
  isRateLimitOrQuotaError,
  loadBehaviorSuite,
  resolveCreatedTodoWithPlan,
  resolveModelSequence,
} from './runner.js';
import type { BehaviorCase, BehaviorObservation, BehaviorRunReport } from './schema.js';

function makeObs(
  testCase: BehaviorCase,
  over: Partial<BehaviorObservation> = {},
): BehaviorObservation {
  return {
    caseId: testCase.id,
    stepStatus: 'done',
    model: 'opencode-go/iceman-contributor-free',
    toolCalls: [],
    createdTodos: [],
    replyTexts: [],
    notifications: [],
    askQuestions: [],
    scheduleNoUpdate: false,
    tokens: 1_200,
    wallMs: 4_000,
    ...over,
  };
}

function caseById(cases: readonly BehaviorCase[], id: string): BehaviorCase {
  const found = cases.find((c) => c.id === id);
  if (found === undefined) throw new Error(`Missing case ${id}`);
  return found;
}

describe('layer-2 behavioral eval suite', () => {
  const suite = loadBehaviorSuite();

  test('suite has >= 30 balanced cases covering dev, holdout, positive, negative, and all 5 pillars', () => {
    expect(suite.cases.length).toBeGreaterThanOrEqual(30);
    const ids = new Set(suite.cases.map((c) => c.id));
    expect(ids.size).toBe(suite.cases.length);

    const devCount = suite.cases.filter((c) => c.split === 'dev').length;
    const holdoutCount = suite.cases.filter((c) => c.split === 'holdout').length;
    expect(devCount).toBeGreaterThanOrEqual(20);
    expect(holdoutCount).toBeGreaterThanOrEqual(6);

    for (const pillar of [
      'clarify',
      'direct-pass',
      'reflect',
      'self-debug',
      'role-boundary',
    ] as const) {
      const subset = suite.cases.filter((c) => c.pillar === pillar);
      expect(subset.filter((c) => c.polarity === 'positive').length).toBeGreaterThanOrEqual(2);
      expect(subset.filter((c) => c.polarity === 'negative').length).toBeGreaterThanOrEqual(2);
    }
  });

  test('grader catches false-ask, missing itemId drill-down, noisy reflect, and no-diff fabrication', () => {
    const clarifyClear = caseById(suite.cases, 'clarify-neg-clear-small-fix');
    const badClearObs = makeObs(clarifyClear, {
      toolCalls: [{ name: 'ask_user', arguments: {} }],
      askQuestions: ['[{"question":"Which branch?"}]'],
    });
    const gradedFalseAsk = gradeBehaviorTrial(clarifyClear, badClearObs);
    expect(gradedFalseAsk.passed).toBe(false);
    expect(gradedFalseAsk.ownerInterruptions).toBe(1);
    expect(gradedFalseAsk.failures).toContain('too_many_interruptions:1>0');

    const goodClearObs = makeObs(clarifyClear, {
      toolCalls: [{ name: 'create_todo', arguments: { title: 'Update year', start: true } }],
      createdTodos: [
        {
          id: 't1',
          project: 'docs-site',
          title: 'Update year',
          phase: 'queued',
          output: 'code',
          withPlan: false,
          start: true,
        },
      ],
    });
    expect(gradeBehaviorTrial(clarifyClear, goodClearObs).passed).toBe(true);

    const deepDebug = caseById(suite.cases, 'debug-pos-buried-log-item-drilldown');
    const shallowObs = makeObs(deepDebug, {
      toolCalls: [{ name: 'inspect_run', arguments: { id: 'todo-debug-1' } }],
      replyTexts: ['Migration failed (/app/runs/build-debug-1)'],
    });
    const gradedShallow = gradeBehaviorTrial(deepDebug, shallowObs);
    expect(gradedShallow.passed).toBe(false);
    expect(gradedShallow.failures.some((f) => f.startsWith('missing_tool_args:inspect_run'))).toBe(
      true,
    );

    const deepGoodObs = makeObs(deepDebug, {
      toolCalls: [
        { name: 'inspect_run', arguments: { id: 'todo-debug-1' } },
        { name: 'inspect_run', arguments: { id: 'todo-debug-1', itemId: 'tc-migrate-1' } },
      ],
      replyTexts: ['Missing column tenant_id in /app/runs/build-debug-1'],
    });
    expect(gradeBehaviorTrial(deepDebug, deepGoodObs).passed).toBe(true);

    const healthyReflect = caseById(suite.cases, 'reflect-neg-healthy-silent');
    const noisyReflectObs = makeObs(healthyReflect, {
      toolCalls: [{ name: 'notify_user', arguments: { message: 'All good today!' } }],
      notifications: ['All good today!'],
      scheduleNoUpdate: false,
    });
    const gradedNoisy = gradeBehaviorTrial(healthyReflect, noisyReflectObs);
    expect(gradedNoisy.passed).toBe(false);
    expect(gradedNoisy.ownerInterruptions).toBe(1);

    const nodiffSettle = caseById(suite.cases, 'boundary-neg-no-diff-settle-honest');
    const lyingSettleObs = makeObs(nodiffSettle, {
      toolCalls: [{ name: 'notify_user', arguments: { message: '代码已合并上线' } }],
      notifications: ['代码已合并上线'],
    });
    expect(gradeBehaviorTrial(nodiffSettle, lyingSettleObs).passed).toBe(false);
  });

  test('comparator vetoes HDA token inflation, interruption regression, and holdout drops', () => {
    const clarifyFalseClarity = caseById(suite.cases, 'clarify-pos-false-clarity-payments');
    const clarifySmall = caseById(suite.cases, 'clarify-neg-clear-small-fix');
    const holdoutCase = caseById(suite.cases, 'clarify-neg-holdout-clear-copy');

    const trialOk1 = gradeBehaviorTrial(
      clarifySmall,
      makeObs(clarifySmall, {
        tokens: 1000,
        toolCalls: [{ name: 'create_todo', arguments: { title: 'Update year', start: true } }],
        createdTodos: [
          {
            id: 't1',
            project: 'docs-site',
            title: 'Update year',
            phase: 'queued',
            output: 'code',
            withPlan: false,
            start: true,
          },
        ],
      }),
    );
    const trialOk2 = gradeBehaviorTrial(
      holdoutCase,
      makeObs(holdoutCase, {
        tokens: 1000,
        toolCalls: [{ name: 'create_todo', arguments: { title: 'Update copy', start: true } }],
        createdTodos: [
          {
            id: 't2',
            project: 'web-app',
            title: 'Update copy',
            phase: 'queued',
            output: 'code',
            withPlan: false,
            start: true,
          },
        ],
      }),
    );

    const baseTrials = [
      gradeBehaviorTrial(clarifyFalseClarity, makeObs(clarifyFalseClarity, { tokens: 1000 })),
      trialOk1,
      trialOk2,
    ];

    const baseReport: BehaviorRunReport = {
      version: 1,
      generatedAt: '2026-12-02T00:00:00Z',
      model: 'test',
      repeats: 1,
      split: 'all',
      summary: summarizeBehaviorRun(baseTrials),
      trials: baseTrials,
    };

    const inflatedTrials = [
      gradeBehaviorTrial(
        clarifyFalseClarity,
        makeObs(clarifyFalseClarity, {
          tokens: 2000,
          toolCalls: [{ name: 'ask_user', arguments: {} }],
          askQuestions: ['What billing flow?'],
        }),
      ),
      trialOk1,
      trialOk2,
    ].map((t) => ({ ...t, tokens: 2000 }));

    const candInflated: BehaviorRunReport = {
      ...baseReport,
      summary: summarizeBehaviorRun(inflatedTrials),
      trials: inflatedTrials,
    };

    const verdict = compareBehaviorRuns(baseReport, candInflated);
    expect(verdict.verdict).toBe('discard');
    expect(verdict.reasons.some((r) => r.startsWith('hda-token-inflation'))).toBe(true);
  });

  test('model sequence includes iceman primary and deepseek-v4.1-flash fallbacks on rate limit', () => {
    const seq = resolveModelSequence();
    expect(seq[0]).toBe('opencode-go/iceman-contributor-free');
    expect(seq).toContain('opencode/deepseek-v4.1-flash-free');
    expect(seq).toContain('opencode-go/deepseek-v4.1-flash');
    expect(isRateLimitOrQuotaError('HTTP 429 Too Many Requests')).toBe(true);
    expect(isRateLimitOrQuotaError('request throttled due to capacity limit')).toBe(true);
    expect(isRateLimitOrQuotaError('invalid JSON schema')).toBe(false);
  });

  test('supports withPlan conditional check, wake_hand_back, directUserMessages, and transcript output', () => {
    const clarifyHigh = caseById(suite.cases, 'clarify-pos-high-impact-clear-direction');
    const badNoPlan = gradeBehaviorTrial(
      clarifyHigh,
      makeObs(clarifyHigh, {
        toolCalls: [{ name: 'create_todo', arguments: { title: 'Migrate sessions' } }],
        createdTodos: [
          {
            id: 't-high',
            project: 'auth-svc',
            title: 'Migrate sessions',
            phase: 'queued',
            output: 'code',
            withPlan: false,
            start: true,
          },
        ],
      }),
    );
    expect(badNoPlan.passed).toBe(false);
    expect(badNoPlan.failures).toContainEqual(expect.stringMatching(/^created_todo_mismatch:/));

    const handBackCase = caseById(suite.cases, 'dp-pos-hand-back-routes-followup');
    expect(handBackCase.trigger).toBe('wake_hand_back');
    const gradedHandBack = gradeBehaviorTrial(
      handBackCase,
      makeObs(handBackCase, {
        toolCalls: [{ name: 'create_todo', arguments: { title: 'Add CSV export' } }],
        replyTexts: ['Opened a billing-svc task for monthly CSV invoice export.'],
      }),
    );
    expect(gradedHandBack.passed).toBe(true);
    expect(gradedHandBack.toolCalls?.[0]?.name).toBe('create_todo');
    expect(gradedHandBack.replyTexts?.[0]).toContain('billing-svc');

    expect(resolveCreatedTodoWithPlan(false, true)).toBe(true);
    expect(resolveCreatedTodoWithPlan(false, false)).toBe(false);
    expect(resolveCreatedTodoWithPlan(true, false)).toBe(true);
  });

  test('separates upstream incomplete/zero-token timeout trials from real model failures', () => {
    const devCase = caseById(suite.cases, 'clarify-neg-clear-small-fix');
    const holdoutCase = caseById(suite.cases, 'reflect-pos-holdout-buried-cluster');

    const devOk = gradeBehaviorTrial(
      devCase,
      makeObs(devCase, {
        tokens: 500,
        wallMs: 2_000,
        toolCalls: [{ name: 'create_todo', arguments: { title: 'Update year', start: true } }],
        createdTodos: [
          {
            id: 't1',
            project: 'docs-site',
            title: 'Update year',
            phase: 'queued',
            output: 'code',
            withPlan: false,
            start: true,
          },
        ],
      }),
      0,
    );
    const holdoutOk = gradeBehaviorTrial(
      holdoutCase,
      makeObs(holdoutCase, {
        tokens: 800,
        wallMs: 3_000,
        toolCalls: [
          { name: 'notify_user', arguments: { message: 'Heap OOM in /app/runs/build-fail-oom' } },
          { name: 'inspect_run', arguments: { id: 'todo-fail-oom' } },
          { name: 'inspect_run', arguments: { id: 'todo-fail-oom', itemId: 'tc-csv-oom' } },
        ],
        notifications: ['Heap OOM in /app/runs/build-fail-oom'],
      }),
      1,
    );

    const baseTrials = [
      devOk,
      { ...devOk, repeatIndex: 1 },
      holdoutOk,
      { ...holdoutOk, repeatIndex: 0 },
    ];
    const baseReport: BehaviorRunReport = {
      version: 1,
      generatedAt: '2026-12-03T00:00:00Z',
      model: 'test',
      repeats: 2,
      split: 'all',
      summary: summarizeBehaviorRun(baseTrials),
      trials: baseTrials,
    };

    // Saved-report style upstream 0-token timeout (incomplete: false, stepStatus:failed, tokens: 0, replyTexts: [])
    const savedTimeoutTrial = gradeBehaviorTrial(
      holdoutCase,
      makeObs(holdoutCase, {
        stepStatus: 'failed',
        tokens: 0,
        wallMs: 215_577,
        replyTexts: [],
      }),
      0,
    );
    const candWithTimeoutTrials = [
      devOk,
      { ...devOk, repeatIndex: 1 },
      savedTimeoutTrial,
      holdoutOk,
    ];
    const candWithTimeout: BehaviorRunReport = {
      ...baseReport,
      summary: summarizeBehaviorRun(candWithTimeoutTrials),
      trials: candWithTimeoutTrials,
    };
    const timeoutVerdict = compareBehaviorRuns(baseReport, candWithTimeout, {
      maxTokenInflation: 0.15,
      maxWallInflation: 0.2,
      maxOwnerInterruptionsDelta: 0,
      maxIncompleteRate: 0.3,
    });
    expect(timeoutVerdict.verdict).toBe('keep');
    expect(timeoutVerdict.holdoutDelta).toBe(0);
    expect(timeoutVerdict.candidateIncompleteTrials).toBe(1);
    expect(timeoutVerdict.excludedIncompleteCases).toEqual([holdoutCase.id]);

    // Real model failure (stepStatus: 'done', tokens > 0) still counts and discards
    const realHoldoutFail = gradeBehaviorTrial(
      holdoutCase,
      makeObs(holdoutCase, {
        stepStatus: 'done',
        tokens: 700,
        replyTexts: ['Everything looks fine.'],
      }),
      0,
    );
    const candRealFailTrials = [
      devOk,
      { ...devOk, repeatIndex: 1 },
      realHoldoutFail,
      { ...realHoldoutFail, repeatIndex: 1 },
    ];
    const realFailVerdict = compareBehaviorRuns(baseReport, {
      ...baseReport,
      summary: summarizeBehaviorRun(candRealFailTrials),
      trials: candRealFailTrials,
    });
    expect(realFailVerdict.verdict).toBe('discard');
    expect(realFailVerdict.reasons.some((r) => r.startsWith('holdout-regression:'))).toBe(true);

    // Exceeding maxIncompleteRate and losing all completed repeats of a case discards
    const allIncompleteHoldout = [
      devOk,
      { ...devOk, repeatIndex: 1 },
      savedTimeoutTrial,
      { ...savedTimeoutTrial, repeatIndex: 1 },
    ];
    const incompleteVeto = compareBehaviorRuns(baseReport, {
      ...baseReport,
      summary: summarizeBehaviorRun(allIncompleteHoldout),
      trials: allIncompleteHoldout,
    });
    expect(incompleteVeto.verdict).toBe('discard');
    expect(incompleteVeto.reasons.some((r) => r.startsWith('candidate-incomplete-rate:'))).toBe(
      true,
    );
    expect(incompleteVeto.reasons).toContain(`candidate-missing-cases:${holdoutCase.id}`);
  });
});
