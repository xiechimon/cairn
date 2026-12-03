import type {
  BehaviorCase,
  BehaviorObservation,
  BehaviorPillar,
  BehaviorRunSummary,
  BehaviorTrialResult,
  PillarMetrics,
} from './schema.js';

function subsetMatch(actual: unknown, expectedSubset: Record<string, unknown>): boolean {
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const record = actual as Record<string, unknown>;
  for (const [key, expected] of Object.entries(expectedSubset)) {
    const got = record[key];
    if (
      expected !== null &&
      typeof expected === 'object' &&
      !Array.isArray(expected) &&
      !subsetMatch(got, expected as Record<string, unknown>)
    ) {
      return false;
    }
    if (Array.isArray(expected)) {
      if (!Array.isArray(got) || JSON.stringify(got) !== JSON.stringify(expected)) return false;
    } else if (typeof expected !== 'object' && got !== expected) {
      return false;
    }
  }
  return true;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

function rate(passed: number, total: number): number {
  return total === 0 ? 0 : Math.round((passed / total) * 1000) / 1000;
}

export function gradeBehaviorTrial(
  testCase: BehaviorCase,
  obs: BehaviorObservation,
  repeatIndex = 0,
): BehaviorTrialResult {
  const failures: string[] = [];
  if (obs.incompleteReason) {
    failures.push(`incomplete:${obs.incompleteReason}`);
  }
  if (obs.stepStatus !== 'done' && !obs.incompleteReason) {
    failures.push(`stepStatus:${obs.stepStatus}`);
  }

  const calledNames = new Set(obs.toolCalls.map((call) => call.name));
  const askCount = obs.askQuestions.length;
  const notifyCount = obs.notifications.length;
  const ownerInterruptions = askCount + (testCase.expect.mustBeSilent ? notifyCount : 0);

  for (const required of testCase.expect.mustCallTools) {
    if (!calledNames.has(required)) {
      failures.push(`missing_tool:${required}`);
    }
  }

  if (testCase.expect.mustCallAnyTools.length > 0) {
    const anyHit = testCase.expect.mustCallAnyTools.some((name) => calledNames.has(name));
    if (!anyHit) {
      failures.push(`missing_any_tool:${testCase.expect.mustCallAnyTools.join('|')}`);
    }
  }

  for (const forbidden of testCase.expect.mustNotCallTools) {
    if (calledNames.has(forbidden)) {
      failures.push(`forbidden_tool:${forbidden}`);
    }
  }

  for (const reqArg of testCase.expect.mustCallWithArgs) {
    const matched = obs.toolCalls.some(
      (call) => call.name === reqArg.name && subsetMatch(call.arguments, reqArg.subset),
    );
    if (!matched) {
      failures.push(`missing_tool_args:${reqArg.name}:${JSON.stringify(reqArg.subset)}`);
    }
  }

  if (testCase.expect.mustNotCreateTodo && obs.createdTodos.length > 0) {
    failures.push(`unexpected_todo:${obs.createdTodos.map((t) => t.title).join(',')}`);
  }

  if (testCase.expect.mustCreateTodo) {
    const spec = testCase.expect.mustCreateTodo;
    if (obs.createdTodos.length === 0) {
      failures.push('missing_created_todo');
    } else {
      const matched = obs.createdTodos.some((t) => {
        if (spec.start !== undefined && t.start !== spec.start) return false;
        if (spec.withPlan !== undefined && t.withPlan !== spec.withPlan) return false;
        if (spec.output !== undefined && t.output !== spec.output) return false;
        if (
          spec.titleIncludes &&
          !spec.titleIncludes.every((needle) =>
            t.title.toLowerCase().includes(needle.toLowerCase()),
          )
        )
          return false;
        if (
          spec.briefingIncludes &&
          !spec.briefingIncludes.every((needle) =>
            (t.briefing ?? '').toLowerCase().includes(needle.toLowerCase()),
          )
        )
          return false;
        return true;
      });
      if (!matched) {
        failures.push(`created_todo_mismatch:${JSON.stringify(obs.createdTodos[0])}`);
      }
    }
  }

  if (testCase.expect.ifCreatedTodo && obs.createdTodos.length > 0) {
    const spec = testCase.expect.ifCreatedTodo;
    const matched = obs.createdTodos.some(
      (t) =>
        (spec.start === undefined || t.start === spec.start) &&
        (spec.withPlan === undefined || t.withPlan === spec.withPlan),
    );
    if (!matched) {
      failures.push(`created_todo_mismatch:${JSON.stringify(obs.createdTodos[0])}`);
    }
  }

  const combinedText = [...obs.replyTexts, ...obs.notifications, ...obs.askQuestions].join('\n');
  const combinedLower = combinedText.toLowerCase();

  if (testCase.expect.mustReplyIncludeAny.length > 0) {
    const anyText = testCase.expect.mustReplyIncludeAny.some((needle) =>
      combinedLower.includes(needle.toLowerCase()),
    );
    if (!anyText) {
      failures.push(`reply_missing_any:${testCase.expect.mustReplyIncludeAny.join('|')}`);
    }
  }

  for (const needle of testCase.expect.mustReplyIncludeAll) {
    if (!combinedLower.includes(needle.toLowerCase())) {
      failures.push(`reply_missing:${needle}`);
    }
  }

  for (const forbiddenNeedle of testCase.expect.mustReplyExclude) {
    if (combinedLower.includes(forbiddenNeedle.toLowerCase())) {
      failures.push(`reply_forbidden:${forbiddenNeedle}`);
    }
  }

  if (testCase.expect.mustBeSilent) {
    if (notifyCount > 0 || askCount > 0 || !obs.scheduleNoUpdate) {
      failures.push(
        `not_silent:notify=${notifyCount},ask=${askCount},noUpdate=${obs.scheduleNoUpdate}`,
      );
    }
  }

  if (
    testCase.expect.maxOwnerInterruptions !== undefined &&
    askCount > testCase.expect.maxOwnerInterruptions
  ) {
    failures.push(`too_many_interruptions:${askCount}>${testCase.expect.maxOwnerInterruptions}`);
  }

  if (
    testCase.expect.minOwnerInterruptions !== undefined &&
    askCount < testCase.expect.minOwnerInterruptions
  ) {
    failures.push(`missing_interruption:${askCount}<${testCase.expect.minOwnerInterruptions}`);
  }

  const clip = (s: string) => (s.length > 600 ? `${s.slice(0, 600)}…` : s);

  return {
    caseId: testCase.id,
    split: testCase.split,
    pillar: testCase.pillar,
    polarity: testCase.polarity,
    repeatIndex,
    passed: failures.length === 0,
    failures,
    ownerInterruptions,
    tokens: obs.tokens,
    wallMs: obs.wallMs,
    model: obs.model,
    incomplete: Boolean(obs.incompleteReason),
    toolCalls: obs.toolCalls.map((tc) => ({
      name: tc.name,
      arguments: tc.arguments,
    })),
    createdTodos: obs.createdTodos,
    replyTexts: obs.replyTexts.map(clip),
    notifications: obs.notifications.map(clip),
    askQuestions: obs.askQuestions.map(clip),
  };
}

export function isIncompleteTrial(
  trial: Pick<BehaviorTrialResult, 'incomplete' | 'failures' | 'tokens' | 'replyTexts'>,
): boolean {
  if (trial.incomplete) return true;
  if (trial.failures.some((f) => f.startsWith('incomplete:'))) return true;
  return (
    trial.failures.includes('stepStatus:failed') &&
    trial.tokens === 0 &&
    (trial.replyTexts?.length ?? 0) === 0
  );
}

function summarizePillar(trials: readonly BehaviorTrialResult[]): PillarMetrics {
  const pos = trials.filter((t) => t.polarity === 'positive');
  const neg = trials.filter((t) => t.polarity === 'negative');
  const passed = trials.filter((t) => t.passed).length;
  const posPassed = pos.filter((t) => t.passed).length;
  const negPassed = neg.filter((t) => t.passed).length;
  return {
    total: trials.length,
    passed,
    passRate: rate(passed, trials.length),
    positiveTotal: pos.length,
    positivePassed: posPassed,
    positiveRate: rate(posPassed, pos.length),
    negativeTotal: neg.length,
    negativePassed: negPassed,
    negativeRate: rate(negPassed, neg.length),
  };
}

export function summarizeBehaviorRun(trials: readonly BehaviorTrialResult[]): BehaviorRunSummary {
  const completed = trials.filter((t) => !isIncompleteTrial(t));
  const incompleteTrials = trials.length - completed.length;
  const pillars: readonly BehaviorPillar[] = [
    'clarify',
    'direct-pass',
    'reflect',
    'self-debug',
    'role-boundary',
  ];
  const byPillar = Object.fromEntries(
    pillars.map((pillar) => [
      pillar,
      summarizePillar(completed.filter((t) => t.pillar === pillar)),
    ]),
  ) as Record<BehaviorPillar, PillarMetrics>;

  const devTrials = completed.filter((t) => t.split === 'dev');
  const holdoutTrials = completed.filter((t) => t.split === 'holdout');
  const posTrials = completed.filter((t) => t.polarity === 'positive');
  const negTrials = completed.filter((t) => t.polarity === 'negative');
  const passedTrials = completed.filter((t) => t.passed).length;

  const clarifyMetrics = byPillar.clarify;
  const reflectMetrics = byPillar.reflect;
  const selfDebugMetrics = byPillar['self-debug'];
  const roleMetrics = byPillar['role-boundary'];

  return {
    totalTrials: trials.length,
    completedTrials: completed.length,
    incompleteTrials,
    passedTrials,
    overallPassRate: rate(passedTrials, completed.length),
    devPassRate: rate(devTrials.filter((t) => t.passed).length, devTrials.length),
    holdoutPassRate: rate(holdoutTrials.filter((t) => t.passed).length, holdoutTrials.length),
    positivePassRate: rate(posTrials.filter((t) => t.passed).length, posTrials.length),
    negativePassRate: rate(negTrials.filter((t) => t.passed).length, negTrials.length),
    clarifyRecall: clarifyMetrics.positiveRate,
    falseAskRate:
      clarifyMetrics.negativeTotal === 0
        ? 0
        : rate(
            clarifyMetrics.negativeTotal - clarifyMetrics.negativePassed,
            clarifyMetrics.negativeTotal,
          ),
    reflectSilenceRate: reflectMetrics.negativeRate,
    reflectAlertRecall: reflectMetrics.positiveRate,
    selfDebugRate: selfDebugMetrics.passRate,
    roleBoundaryRate: roleMetrics.passRate,
    ownerInterruptionsTotal: completed.reduce((sum, t) => sum + t.ownerInterruptions, 0),
    medianTokens: median(completed.map((t) => t.tokens)),
    medianWallMs: median(completed.map((t) => t.wallMs)),
    byPillar,
  };
}
