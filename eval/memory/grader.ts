import type { MemoryDimension, MemoryEvalCase } from './schema.js';

export interface MemoryCaseGrade {
  caseId: string;
  dimension: MemoryDimension;
  passed: boolean;
  recallAtK: number;
  answerPassed: boolean;
  reasons: string[];
}

export interface MemorySuiteSummary {
  total: number;
  passed: number;
  passRate: number;
  meanRecallAtK: number;
  byDimension: Record<MemoryDimension, { total: number; passed: number; passRate: number }>;
  results: MemoryCaseGrade[];
}

export function scoreRecallAtK(
  expectedIds: readonly string[],
  retrievedIds: readonly string[],
): number {
  if (expectedIds.length === 0) return 1;
  const retrieved = new Set(retrievedIds);
  let hits = 0;
  for (const id of expectedIds) {
    if (retrieved.has(id)) hits += 1;
  }
  return hits / expectedIds.length;
}

export function gradeMemoryCase(
  testCase: MemoryEvalCase,
  observation: { retrievedIds: readonly string[]; answer: string },
): MemoryCaseGrade {
  const reasons: string[] = [];
  const recallAtK = scoreRecallAtK(testCase.expectedMemoryIds, observation.retrievedIds);
  if (recallAtK < 1) {
    reasons.push(
      `recall_miss: retrieved ${observation.retrievedIds.join(',') || 'none'}, expected ${testCase.expectedMemoryIds.join(',')}`,
    );
  }
  const lower = observation.answer.toLowerCase();
  const matchedRequired =
    testCase.mustIncludeAny.length === 0 ||
    testCase.mustIncludeAny.some((needle) => lower.includes(needle.toLowerCase()));
  if (!matchedRequired) {
    reasons.push(`missing_expected_fact: none of [${testCase.mustIncludeAny.join(', ')}]`);
  }
  const hitForbidden = testCase.mustNotInclude.filter((needle) =>
    lower.includes(needle.toLowerCase()),
  );
  if (hitForbidden.length > 0) {
    reasons.push(`stale_or_forbidden_fact: [${hitForbidden.join(', ')}]`);
  }
  const answerPassed = matchedRequired && hitForbidden.length === 0;
  const passed = answerPassed && (testCase.expectAbstention || recallAtK >= 1);
  return {
    caseId: testCase.id,
    dimension: testCase.dimension,
    passed,
    recallAtK,
    answerPassed,
    reasons,
  };
}

export function summarizeMemorySuite(results: readonly MemoryCaseGrade[]): MemorySuiteSummary {
  const byDimension = {
    'single-session-extraction': { total: 0, passed: 0, passRate: 0 },
    'multi-hop-reasoning': { total: 0, passed: 0, passRate: 0 },
    'temporal-reasoning': { total: 0, passed: 0, passRate: 0 },
    'knowledge-update': { total: 0, passed: 0, passRate: 0 },
    abstention: { total: 0, passed: 0, passRate: 0 },
  };
  let passed = 0;
  let recallSum = 0;
  for (const r of results) {
    byDimension[r.dimension].total += 1;
    if (r.passed) {
      passed += 1;
      byDimension[r.dimension].passed += 1;
    }
    recallSum += r.recallAtK;
  }
  for (const dim of Object.values(byDimension)) {
    dim.passRate = dim.total === 0 ? 0 : dim.passed / dim.total;
  }
  return {
    total: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    meanRecallAtK: results.length === 0 ? 0 : recallSum / results.length,
    byDimension,
    results: [...results],
  };
}
