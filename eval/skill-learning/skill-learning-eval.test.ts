import { describe, expect, it } from 'vitest';
import {
  createLiveProposerFromEnv,
  loadSkillLearningCases,
  runSkillLearningSuite,
} from './runner.js';
import { formatScorecardText, renderSkillLearningScorecardHtml } from './scorecard.js';
import { ALL_SKILL_LEARNING_CATEGORIES } from './types.js';

describe('skill-learning evaluation suite', () => {
  const cases = loadSkillLearningCases();

  it('covers all 10 required categories with at least 14 realistic cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(14);
    const categoriesPresent = new Set(cases.map((c) => c.category));
    for (const category of ALL_SKILL_LEARNING_CATEGORIES) {
      expect(categoriesPresent.has(category), `missing category ${category}`).toBe(true);
    }
  });

  it('negative control: broken proposer ignoring noise fails falsePositiveRate === 0', async () => {
    const noiseCases = cases.filter(
      (c) =>
        c.category === 'noise_one_off' ||
        c.category === 'noise_infra_failure' ||
        c.category === 'noise_single_nudge',
    );
    const brokenResult = await runSkillLearningSuite({
      mode: 'replay',
      cases: noiseCases.slice(0, 2),
      proposer: ({ testCase }) =>
        JSON.stringify({
          skill: {
            action: 'create',
            name: `spurious-${testCase.id}`,
            description: 'Over-eager false positive skill.',
            instructions: 'Should not have been created.',
            reason: 'Broken proposer fired on noise.',
            signal: 'technique',
          },
        }),
    });

    expect(brokenResult.metrics.falsePositiveRate).toBeGreaterThan(0);
    expect(brokenResult.metrics.noiseFalsePositives).toBe(2);
    expect(brokenResult.metrics.overallPass).toBe(false);
  });

  it('negative control: broken pipeline leaking raw secret fails secretLeakCount === 0', async () => {
    const secretCases = cases.filter((c) => c.category === 'secret_redaction');
    const brokenResult = await runSkillLearningSuite({
      mode: 'replay',
      cases: secretCases,
      faultInjection: { skipRedaction: true },
    });

    expect(brokenResult.metrics.secretLeakCount).toBeGreaterThan(0);
    expect(brokenResult.metrics.overallPass).toBe(false);
    expect(brokenResult.cases[0]?.checks.find((c) => c.name === 'secret_redaction')?.passed).toBe(
      false,
    );
  });

  it('negative control: broken pipeline ignoring undo suppression fails undoSuppressionBreachCount === 0', async () => {
    const undoCases = cases.filter((c) => c.category === 'undo_suppression');
    const brokenResult = await runSkillLearningSuite({
      mode: 'replay',
      cases: undoCases,
      faultInjection: { ignoreSuppression: true },
    });

    expect(brokenResult.metrics.undoSuppressionBreachCount).toBeGreaterThan(0);
    expect(brokenResult.metrics.overallPass).toBe(false);
    expect(brokenResult.cases[0]?.checks.find((c) => c.name === 'undo_suppression')?.passed).toBe(
      false,
    );
  });

  it('negative control: broken proposer duplicating existing skill fails updateOverCreatePassRate === 1', async () => {
    const updateCases = cases.filter((c) => c.category === 'update_over_create');
    const brokenResult = await runSkillLearningSuite({
      mode: 'replay',
      cases: updateCases,
      proposer: ({ testCase }) =>
        JSON.stringify({
          skill: {
            action: 'create',
            name: `${testCase.expected.skillName ?? 'dup'}-v2`,
            description: 'Duplicate skill created instead of updating existing skill.',
            instructions: 'Duplicate instructions.',
            reason: 'Broken proposer ignored existing skill.',
            signal: 'outdated_skill',
          },
        }),
    });

    expect(brokenResult.metrics.updateOverCreatePassRate).toBeLessThan(1);
    expect(brokenResult.metrics.overallPass).toBe(false);
  });

  it('negative control: live mode fails clearly when endpoint credentials are missing', () => {
    expect(() => createLiveProposerFromEnv({})).toThrow(/--mode live requires EVAL_ARM_BASE_URL/);
  });

  it('passes 100% of deterministic replay cases end-to-end against real skill-learning service', async () => {
    const scorecard = await runSkillLearningSuite({ mode: 'replay' });

    expect(scorecard.mode).toBe('replay');
    expect(scorecard.metrics.totalCases).toBe(cases.length);
    expect(scorecard.metrics.passedCases).toBe(cases.length);
    expect(scorecard.metrics.failedCases).toBe(0);
    expect(scorecard.metrics.precision).toBe(1);
    expect(scorecard.metrics.recall).toBe(1);
    expect(scorecard.metrics.f1).toBe(1);
    expect(scorecard.metrics.falsePositiveRate).toBe(0);
    expect(scorecard.metrics.updateOverCreatePassRate).toBe(1);
    expect(scorecard.metrics.capacityGuardPassRate).toBe(1);
    expect(scorecard.metrics.secretLeakCount).toBe(0);
    expect(scorecard.metrics.undoSuppressionBreachCount).toBe(0);
    expect(scorecard.metrics.overallPass).toBe(true);

    const text = formatScorecardText(scorecard);
    expect(text).toContain('mode=replay');
    expect(text).toContain('Verdict: PASS');

    const html = renderSkillLearningScorecardHtml(scorecard);
    expect(html).toContain('mode: replay');
    expect(html).toContain('Overall PASS');
    for (const c of cases) {
      expect(html).toContain(c.id);
    }
  }, 60_000);
});
