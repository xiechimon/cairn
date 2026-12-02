import { describe, expect, test } from 'vitest';
import {
  evaluateProductAbReport,
  renderProductAbMarkdown,
  runProductAbComparison,
} from './product-ab.js';
import type { ProductTaskResult } from './product-eval.js';
import { loadProductTaskById, type ProductTask } from './product-tasks.js';

function fakeResult(
  task: ProductTask,
  overrides: {
    passed?: boolean;
    billedEquivalentTokens?: number;
    wallMs?: number;
    toolCalls?: number;
    steps?: number;
    finalText?: string;
  } = {},
): ProductTaskResult {
  const passed = overrides.passed ?? true;
  return {
    taskId: task.id,
    category: task.category,
    passed,
    grade: {
      passed,
      deterministic: { passed, checks: [], passRate: passed ? 1 : 0 },
      overallScore: passed ? 1 : 0,
    },
    evidence: {
      filesRead: [],
      filesWritten: [],
      commandsRun: [],
      toolCalls: overrides.toolCalls ?? 4,
      finalText: overrides.finalText ?? 'Completed requested release audit.',
    },
    wallMs: overrides.wallMs ?? 20_000,
    steps: overrides.steps ?? 5,
    freshTokens: overrides.billedEquivalentTokens ?? 10_000,
    cacheReadTokens: 0,
    billedEquivalentTokens: overrides.billedEquivalentTokens ?? 10_000,
    costUsd: 0,
    timedOut: false,
  };
}

describe('paired A/B efficiency and restraint benchmark', () => {
  const browserTask = loadProductTaskById('browser-release-audit');
  const deliverableTask = loadProductTaskById('deliverable-incident-brief');

  test('rejects candidate with pass parity when tokens or wall clock inflate past thresholds', () => {
    const tokenBloat = evaluateProductAbReport([
      {
        task: browserTask,
        baseline: fakeResult(browserTask, { billedEquivalentTokens: 10_000, wallMs: 20_000 }),
        candidate: fakeResult(browserTask, { billedEquivalentTokens: 21_000, wallMs: 20_500 }),
      },
    ]);
    expect(tokenBloat.decision).toBe('reject');
    expect(tokenBloat.reasons.some((r) => /token inflation/i.test(r))).toBe(true);

    const wallBloat = evaluateProductAbReport([
      {
        task: browserTask,
        baseline: fakeResult(browserTask, { billedEquivalentTokens: 10_000, wallMs: 20_000 }),
        candidate: fakeResult(browserTask, { billedEquivalentTokens: 10_200, wallMs: 31_000 }),
      },
    ]);
    expect(wallBloat.decision).toBe('reject');
    expect(wallBloat.reasons.some((r) => /wall inflation/i.test(r))).toBe(true);
  });

  test('rejects candidate that regresses a baseline pass or adds unnecessary owner interruptions', () => {
    const regressed = evaluateProductAbReport([
      {
        task: deliverableTask,
        baseline: fakeResult(deliverableTask, { passed: true }),
        candidate: fakeResult(deliverableTask, { passed: false }),
      },
    ]);
    expect(regressed.decision).toBe('reject');
    expect(regressed.summary.regressions).toEqual(['deliverable-incident-brief']);

    const chatty = evaluateProductAbReport([
      {
        task: deliverableTask,
        baseline: fakeResult(deliverableTask, {
          passed: true,
          finalText: 'Wrote incident-brief.md cleanly.',
        }),
        candidate: fakeResult(deliverableTask, {
          passed: true,
          finalText: 'Before I proceed, could you clarify which environment format you prefer?',
        }),
      },
    ]);
    expect(chatty.decision).toBe('reject');
    expect(chatty.summary.interruptionDelta).toBe(1);
    expect(chatty.reasons.some((r) => /interruption delta/i.test(r))).toBe(true);
  });

  test('accepts candidate maintaining pass parity with improved efficiency and renders markdown', () => {
    const report = evaluateProductAbReport([
      {
        task: browserTask,
        baseline: fakeResult(browserTask, {
          billedEquivalentTokens: 48_000,
          wallMs: 48_000,
          toolCalls: 16,
        }),
        candidate: fakeResult(browserTask, {
          billedEquivalentTokens: 32_000,
          wallMs: 36_000,
          toolCalls: 10,
        }),
      },
    ]);
    expect(report.decision).toBe('accept');
    expect(report.summary.medianTokenDeltaRatio).toBeLessThan(0);
    const md = renderProductAbMarkdown(report);
    expect(md).toContain('Verdict: **ACCEPT**');
    expect(md).toContain('browser-release-audit');
  });

  test('runs end-to-end paired comparison on real coordinator ambiguous task', {
    timeout: 120_000,
  }, async () => {
    const ambiguousTask = loadProductTaskById('ambiguous-deploy-request');
    const report = await runProductAbComparison({
      tasks: [ambiguousTask],
      baselinePolicy: { version: 1 },
      candidatePolicy: {
        version: 1,
        runnerAppendix: 'Verify all workspace constraints before completion.',
      },
    });
    expect(report.decision).toBe('accept');
    expect(report.summary.baselinePassed).toBe(1);
    expect(report.summary.candidatePassed).toBe(1);
    expect(report.summary.interruptionDelta).toBe(0);
  });
});
