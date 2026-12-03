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

  it('covers every category with at least 40 cases, 20 of them noise', () => {
    expect(cases.length).toBeGreaterThanOrEqual(40);
    const noise = cases.filter((c) => c.category.startsWith('noise_'));
    expect(noise.length).toBeGreaterThanOrEqual(20);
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
        c.category === 'noise_single_nudge' ||
        c.category === 'noise_single_correction',
    );
    const brokenResult = await runSkillLearningSuite({
      mode: 'replay',
      cases: noiseCases
        .filter((c) => c.transcript.filter((t) => t.role === 'user').length >= 2)
        .slice(0, 2),
      proposer: ({ testCase, prompt }) =>
        JSON.stringify({
          skill: {
            action: 'create',
            name: `spurious-${testCase.id}`,
            description: 'Over-eager false positive skill.',
            instructions: '## Procedure\n1. Should not have been created.\n2. Fired on noise.',
            reason: 'Broken proposer fired on noise and over-cited every user message.',
            signal: 'correction',
            evidence: {
              messages: [...prompt.matchAll(/^\[(\d+)\] User:/gm)].map((m) => Number(m[1])),
              steps: [],
            },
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

  it('live scoring accepts any slug for a create but still binds update targets', async () => {
    const createCase = cases.find((c) => c.id === 'correction-git-staging');
    const updateCase = cases.find((c) => c.id === 'update-over-create-deploy-checklist');
    if (createCase === undefined || updateCase === undefined) throw new Error('fixture missing');
    const renamed = ({ scriptedRaw }: { scriptedRaw: string }) => {
      const answer = JSON.parse(scriptedRaw) as { skill: { name: string } };
      answer.skill.name = `${answer.skill.name}-renamed`;
      return JSON.stringify(answer);
    };
    const live = await runSkillLearningSuite({
      mode: 'live',
      cases: [createCase],
      proposer: renamed,
    });
    expect(live.cases[0]?.passed).toBe(true);
    const replay = await runSkillLearningSuite({
      mode: 'replay',
      cases: [createCase],
      proposer: renamed,
    });
    expect(replay.cases[0]?.passed).toBe(false);
    const liveUpdate = await runSkillLearningSuite({
      mode: 'live',
      cases: [updateCase],
      proposer: renamed,
    });
    expect(liveUpdate.cases[0]?.passed).toBe(false);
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
