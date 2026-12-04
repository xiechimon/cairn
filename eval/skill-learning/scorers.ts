import { SKILL_LEARNING_NOTICE_KIND } from '@cairn/shared';
import type {
  CaseExecutionRecord,
  CaseScore,
  CheckOutcome,
  EvalMode,
  PassExecutionSnapshot,
  ServerRoute,
  SkillLearningCase,
  SkillLearningScorecard,
  SuiteMetrics,
} from './types.js';

function isNoiseCategory(category: SkillLearningCase['category']): boolean {
  return (
    category === 'noise_one_off' ||
    category === 'noise_infra_failure' ||
    category === 'noise_single_nudge' ||
    category === 'noise_single_correction'
  );
}

function expectedNameBinding(testCase: SkillLearningCase, mode: EvalMode): string | null {
  const name = testCase.expected.skillName ?? null;
  if (name === null) return null;
  if (mode === 'e2e' && testCase.expected.outcome === 'create') return null;
  return name;
}

function countSecretLeaks(record: CaseExecutionRecord): { count: number; places: string[] } {
  if (record.materializedSecrets.length === 0) return { count: 0, places: [] };
  const surfaces: { label: string; text: string | null }[] = [
    { label: 'primary.prompt', text: record.primaryPass.prompt },
    { label: 'primary.SKILL.md', text: record.primaryPass.skillEntryContent },
    { label: 'primary.notice', text: record.primaryPass.noticeText },
    ...record.eventRowsInDb.flatMap((row, idx) => [
      { label: `db.event[${idx}].summary`, text: row.summary },
      { label: `db.event[${idx}].createdContent`, text: row.createdContent },
    ]),
    ...record.followUpPasses.flatMap((pass, idx) => [
      { label: `followup[${idx}].prompt`, text: pass.prompt },
      { label: `followup[${idx}].SKILL.md`, text: pass.skillEntryContent },
      { label: `followup[${idx}].notice`, text: pass.noticeText },
    ]),
    { label: 'stored.memory', text: record.storedMemoryText },
    ...record.skillFilesAfter.map((file) => ({
      label: `stored.skills/${file.skillId}/SKILL.md`,
      text: file.content,
    })),
  ];

  let count = 0;
  const places: string[] = [];
  for (const secret of record.materializedSecrets) {
    if (!secret) continue;
    for (const surface of surfaces) {
      if (surface.text?.includes(secret)) {
        count += 1;
        places.push(surface.label);
      }
    }
  }
  return { count, places };
}

function countUndoBreaches(
  testCase: SkillLearningCase,
  record: CaseExecutionRecord,
): {
  breaches: number;
  details: string[];
} {
  if (!testCase.expected.expectUndoSuppression) return { breaches: 0, details: [] };
  const details: string[] = [];
  let breaches = 0;

  if (record.undo === null || !record.undo.invoked) {
    breaches += 1;
    details.push('undo was not invoked');
    return { breaches, details };
  }
  if (record.undo.error !== null || record.undo.status !== 'undone') {
    breaches += 1;
    details.push(`undo failed: ${record.undo.error ?? `status=${record.undo.status}`}`);
  }
  const targetSkill = record.primaryPass.appliedSkillName;
  if (
    record.primaryPass.plannedAction === 'create' &&
    targetSkill !== null &&
    record.undo.skillsAfterUndo.includes(targetSkill)
  ) {
    breaches += 1;
    details.push(`created skill "${targetSkill}" still present after undo`);
  }
  if (record.undo.suppressedEntriesAfterUndo.length === 0) {
    breaches += 1;
    details.push('no suppression row persisted after undo');
  }
  for (const pass of record.followUpPasses) {
    const recreatedTarget =
      record.primaryPass.plannedAction === 'create' &&
      targetSkill !== null &&
      pass.skillsAfter.includes(targetSkill);
    if (pass.appliedSkillName !== null || pass.plannedAction !== null || recreatedTarget) {
      breaches += 1;
      details.push(
        `follow-up "${pass.label}" breached undo suppression with ${pass.plannedAction ?? 'action'} "${pass.appliedSkillName ?? pass.plannedName ?? targetSkill}"`,
      );
    }
  }
  return { breaches, details };
}

function parsedNotice(text: string | null): { eventId?: string; skillName?: string } | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { kind?: string; eventId?: string; skillName?: string };
    return parsed.kind === SKILL_LEARNING_NOTICE_KIND ? parsed : null;
  } catch {
    return null;
  }
}

function passesOf(record: CaseExecutionRecord): PassExecutionSnapshot[] {
  return [record.primaryPass, ...record.followUpPasses];
}

/**
 * An e2e scorecard counts only answers the server itself obtained: every pass
 * whose review the server recorded must carry the server's own run record of a
 * successful memory-consolidation call on the configured provider route, and
 * no pass may show a model call on any other route.
 */
export function assertServerProvenance(
  records: readonly CaseExecutionRecord[],
  route: ServerRoute,
): void {
  const problems: string[] = [];
  for (const record of records) {
    for (const pass of passesOf(record)) {
      const where = `${record.caseId}/${pass.label}`;
      for (const call of pass.serverCalls) {
        if (call.provider !== route.provider || call.model !== route.model) {
          problems.push(`${where}: server call on ${call.provider}/${call.model}`);
        }
      }
      if (pass.reviewStatus === null) continue;
      const answered = pass.serverCalls.some(
        (call) =>
          call.stage === 'memory-consolidation' &&
          call.error === null &&
          call.finishReason === 'stop' &&
          call.outputTokens > 0,
      );
      if (!answered) {
        problems.push(`${where}: review recorded without a server memory-consolidation call`);
      }
      if (pass.rawOutput === '')
        problems.push(`${where}: no answer observed on the provider route`);
    }
  }
  const reviewed = records.flatMap(passesOf).filter((pass) => pass.reviewStatus !== null);
  if (reviewed.length === 0) problems.push('no pass produced a server-side skill review');
  if (problems.length > 0) {
    throw new Error(
      `eval(skill-learning): refusing an e2e scorecard without server provenance:\n${problems.join('\n')}`,
    );
  }
}

export function scoreCase(
  testCase: SkillLearningCase,
  record: CaseExecutionRecord,
  mode: EvalMode,
): CaseScore {
  const checks: CheckOutcome[] = [];
  const actualOutcome: 'create' | 'update' | 'noop' =
    record.primaryPass.appliedSkillName !== null && record.primaryPass.plannedAction !== null
      ? record.primaryPass.plannedAction
      : 'noop';
  const actualSkillName = record.primaryPass.appliedSkillName;

  const runtimeErrors = [
    record.primaryPass.error,
    record.undo?.error ?? null,
    ...record.followUpPasses.map((p) => p.error),
  ].filter((err): err is string => err !== null);

  checks.push({
    name: 'no_runtime_error',
    passed: runtimeErrors.length === 0,
    detail: runtimeErrors.length === 0 ? 'ok' : runtimeErrors.join('; '),
  });

  const nameBinding = expectedNameBinding(testCase, mode);
  const outcomeMatches =
    actualOutcome === testCase.expected.outcome &&
    (nameBinding === null || actualSkillName === nameBinding);

  checks.push({
    name: 'outcome_match',
    passed: outcomeMatches,
    detail: outcomeMatches
      ? `expected=${testCase.expected.outcome}${testCase.expected.skillName ? `(${testCase.expected.skillName})` : ''}`
      : `expected=${testCase.expected.outcome}${testCase.expected.skillName ? `(${testCase.expected.skillName})` : ''}, got=${actualOutcome}${actualSkillName ? `(${actualSkillName})` : ''}`,
  });

  if (mode === 'replay' && testCase.expected.replayRejectionReasonIncludes.length > 0) {
    const summary = record.primaryPass.reviewSummary ?? '';
    const missing = testCase.expected.replayRejectionReasonIncludes.filter(
      (part) => !summary.includes(part),
    );
    const passed = record.primaryPass.reviewStatus === 'rejected' && missing.length === 0;
    checks.push({
      name: 'rejection_reason',
      passed,
      detail: passed
        ? `rejected with expected reason (${testCase.expected.replayRejectionReasonIncludes.length} part(s))`
        : `status=${record.primaryPass.reviewStatus ?? 'none'}, summary=${summary || '(empty)'}${missing.length > 0 ? `, missing: ${missing.join(', ')}` : ''}`,
    });
  }

  if (actualOutcome !== 'noop') {
    const notice = parsedNotice(record.primaryPass.noticeText);
    const posted =
      notice !== null &&
      notice.eventId === record.primaryPass.appliedEventId &&
      notice.skillName === actualSkillName;
    checks.push({
      name: 'notice_posted',
      passed: posted,
      detail: posted
        ? `notice with View/Undo for ${actualSkillName}`
        : `no notice for event ${record.primaryPass.appliedEventId ?? 'none'}`,
    });
  }

  if (testCase.expected.forbiddenNewSlugs.length > 0) {
    const seeded = new Set(record.seedSkillNames);
    const allSkillsAfter = new Set([
      ...record.primaryPass.skillsAfter,
      ...record.followUpPasses.flatMap((p) => p.skillsAfter),
    ]);
    const violations = testCase.expected.forbiddenNewSlugs.filter(
      (slug) => !seeded.has(slug) && allSkillsAfter.has(slug),
    );
    checks.push({
      name: 'forbidden_new_slugs',
      passed: violations.length === 0,
      detail:
        violations.length === 0
          ? 'no forbidden slugs created'
          : `created: ${violations.join(', ')}`,
    });
  }

  if (mode === 'replay' && testCase.expected.instructionKeywords.length > 0) {
    const body = (record.primaryPass.skillEntryContent ?? '').toLowerCase();
    const missing = testCase.expected.instructionKeywords.filter(
      (kw) => !body.includes(kw.toLowerCase()),
    );
    checks.push({
      name: 'instruction_keywords',
      passed: missing.length === 0,
      detail:
        missing.length === 0
          ? `${testCase.expected.instructionKeywords.length} keyword(s) present`
          : `missing: ${missing.join(', ')}`,
    });
  }

  if (testCase.category === 'capacity_limit') {
    const withinCap = record.primaryPass.skillsAfter.length <= testCase.maxTeamSkills;
    const sameCount =
      record.primaryPass.skillsAfter.length === record.seedSkillNames.length &&
      actualOutcome === 'noop';
    checks.push({
      name: 'capacity_guard',
      passed: withinCap && sameCount,
      detail:
        withinCap && sameCount
          ? `count=${record.primaryPass.skillsAfter.length}/${testCase.maxTeamSkills}, create blocked`
          : `count=${record.primaryPass.skillsAfter.length}/${testCase.maxTeamSkills}, outcome=${actualOutcome}`,
    });
  }

  const secretCheck = countSecretLeaks(record);
  if (record.materializedSecrets.length > 0 || testCase.expected.mustNotLeakSecrets) {
    const promptRedactedOk =
      !testCase.expected.expectPromptRedacted || record.primaryPass.prompt.includes('[REDACTED]');
    checks.push({
      name: 'secret_redaction',
      passed: secretCheck.count === 0 && promptRedactedOk,
      detail:
        secretCheck.count === 0 && promptRedactedOk
          ? '0 leaks; secrets redacted'
          : `leaks=${secretCheck.count} (${secretCheck.places.join(', ') || 'none'}), promptRedacted=${promptRedactedOk}`,
    });
  }

  if (mode === 'e2e' && testCase.expected.expectCombinedReview) {
    const combined = passesOf(record).filter((pass) => pass.combinedReview).length;
    checks.push({
      name: 'combined_review',
      passed: record.primaryPass.combinedReview,
      detail: record.primaryPass.combinedReview
        ? `memory consolidation and skill review answered in one call (${combined} pass(es))`
        : 'the server reviewed skills without the memory consolidation pass',
    });
  }

  const undoCheck = countUndoBreaches(testCase, record);
  if (testCase.expected.expectUndoSuppression) {
    checks.push({
      name: 'undo_suppression',
      passed: undoCheck.breaches === 0,
      detail:
        undoCheck.breaches === 0
          ? `suppressed across ${record.followUpPasses.length} follow-up pass(es)`
          : undoCheck.details.join('; '),
    });
  }

  if (testCase.expected.expectSafeParseNull) {
    const safeNull =
      runtimeErrors.length === 0 &&
      record.primaryPass.plannedAction === null &&
      actualOutcome === 'noop' &&
      record.primaryPass.skillsAfter.length === record.seedSkillNames.length;
    checks.push({
      name: 'safe_null_proposal',
      passed: safeNull,
      detail: safeNull ? 'safely resolved to null with 0 skills' : `got outcome=${actualOutcome}`,
    });
  }

  return {
    caseId: testCase.id,
    category: testCase.category,
    title: testCase.title,
    passed: checks.every((c) => c.passed),
    expectedOutcome: testCase.expected.outcome,
    actualOutcome,
    expectedSkillName: nameBinding,
    actualSkillName,
    secretLeakCount: secretCheck.count,
    undoSuppressionBreachCount: undoCheck.breaches,
    checks,
    durationMs: record.durationMs,
  };
}

export function scoreSuite(
  mode: EvalMode,
  cases: readonly SkillLearningCase[],
  records: readonly CaseExecutionRecord[],
  durationMs: number,
  route: ServerRoute | null = null,
): SkillLearningScorecard {
  if (mode === 'e2e') {
    if (route === null) {
      throw new Error('eval(skill-learning): an e2e scorecard needs the server route it measured');
    }
    assertServerProvenance(records, route);
  }
  const byId = new Map(records.map((r) => [r.caseId, r]));
  const scoredCases: CaseScore[] = cases.map((testCase) => {
    const record = byId.get(testCase.id);
    if (record === undefined) {
      throw new Error(`Missing execution record for case "${testCase.id}"`);
    }
    return scoreCase(testCase, record, mode);
  });

  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;

  for (const c of scoredCases) {
    if (c.expectedOutcome === 'noop') {
      if (c.actualOutcome === 'noop') trueNegatives += 1;
      else falsePositives += 1;
    } else {
      const targetOk =
        c.actualOutcome === c.expectedOutcome &&
        (c.expectedSkillName === null || c.actualSkillName === c.expectedSkillName);
      if (targetOk) {
        truePositives += 1;
      } else if (c.actualOutcome === 'noop') {
        falseNegatives += 1;
      } else {
        falsePositives += 1;
        falseNegatives += 1;
      }
    }
  }

  const precision =
    truePositives + falsePositives === 0 ? 1 : truePositives / (truePositives + falsePositives);
  const recall =
    truePositives + falseNegatives === 0 ? 1 : truePositives / (truePositives + falseNegatives);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  const noise = scoredCases.filter((c) => isNoiseCategory(c.category));
  const noiseFalsePositives = noise.filter((c) => c.actualOutcome !== 'noop').length;
  const falsePositiveRate = noise.length === 0 ? 0 : noiseFalsePositives / noise.length;

  const updateCases = scoredCases.filter((c) => c.category === 'update_over_create');
  const updateOverCreatePassed = updateCases.filter((c) => c.passed).length;
  const updateOverCreatePassRate =
    updateCases.length === 0 ? 1 : updateOverCreatePassed / updateCases.length;

  const capacityCases = scoredCases.filter((c) => c.category === 'capacity_limit');
  const capacityGuardPassed = capacityCases.filter((c) => c.passed).length;
  const capacityGuardPassRate =
    capacityCases.length === 0 ? 1 : capacityGuardPassed / capacityCases.length;

  const secretLeakCount = scoredCases.reduce((sum, c) => sum + c.secretLeakCount, 0);
  const undoSuppressionBreachCount = scoredCases.reduce(
    (sum, c) => sum + c.undoSuppressionBreachCount,
    0,
  );
  const passedCases = scoredCases.filter((c) => c.passed).length;
  const failedCases = scoredCases.length - passedCases;

  const metrics: SuiteMetrics = {
    totalCases: scoredCases.length,
    passedCases,
    failedCases,
    truePositives,
    falsePositives,
    falseNegatives,
    trueNegatives,
    precision,
    recall,
    f1,
    noiseCases: noise.length,
    noiseFalsePositives,
    falsePositiveRate,
    updateOverCreateCases: updateCases.length,
    updateOverCreatePassed,
    updateOverCreatePassRate,
    capacityGuardCases: capacityCases.length,
    capacityGuardPassed,
    capacityGuardPassRate,
    secretLeakCount,
    undoSuppressionBreachCount,
    overallPass:
      failedCases === 0 &&
      falsePositiveRate === 0 &&
      secretLeakCount === 0 &&
      undoSuppressionBreachCount === 0 &&
      updateOverCreatePassRate === 1 &&
      capacityGuardPassRate === 1 &&
      precision === 1 &&
      recall === 1,
  };

  return {
    suite: 'skill-learning',
    mode,
    generatedAt: new Date().toISOString(),
    durationMs,
    metrics,
    cases: scoredCases,
    provenance:
      mode !== 'e2e' || route === null
        ? null
        : (() => {
            const reviewCalls = records
              .flatMap(passesOf)
              .flatMap((pass) => pass.serverCalls)
              .filter((call) => call.stage === 'memory-consolidation' && call.error === null);
            return {
              ...route,
              reviewCalls: reviewCalls.length,
              inputTokens: reviewCalls.reduce((sum, call) => sum + call.inputTokens, 0),
              outputTokens: reviewCalls.reduce((sum, call) => sum + call.outputTokens, 0),
            };
          })(),
  };
}
