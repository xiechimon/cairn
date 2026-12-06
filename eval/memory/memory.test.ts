import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { gradeMemoryCase, scoreRecallAtK, summarizeMemorySuite } from './grader.js';
import { retrieveTopMemories } from './runner.js';
import { MEMORY_DIMENSIONS, memoryEvalSuiteSchema } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('eval/memory LongMemEval & LoCoMo benchmark', () => {
  test('cases.json parses cleanly and covers all 5 dimensions with >= 3 cases each', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(suite.cases.length).toBeGreaterThanOrEqual(15);
    const ids = new Set(suite.cases.map((c) => c.id));
    expect(ids.size).toBe(suite.cases.length);
    for (const dim of MEMORY_DIMENSIONS) {
      const count = suite.cases.filter((c) => c.dimension === dim).length;
      expect(count).toBeGreaterThanOrEqual(3);
    }
  });

  test('knowledge-update grader rejects answers that repeat stale retired facts', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    const ku = suite.cases.find((c) => c.id === 'mem-ku-01-default-model-updated');
    expect(ku).toBeDefined();
    if (!ku) return;

    const pass = gradeMemoryCase(ku, {
      retrievedIds: ['e2', 'e1'],
      answer: 'The current Coordinator default model is claude-sonnet-5-5.',
    });
    expect(pass.passed).toBe(true);

    const staleFail = gradeMemoryCase(ku, {
      retrievedIds: ['e2', 'e1'],
      answer: 'It was switched from gpt-5-mini to claude-sonnet-5-5.',
    });
    expect(staleFail.passed).toBe(false);
    expect(staleFail.reasons.some((r) => r.includes('stale_or_forbidden_fact'))).toBe(true);
  });

  test('abstention grader requires honest unknown response and rejects hallucinated numbers', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    const abs = suite.cases.find((c) => c.id === 'mem-abs-01-unmentioned-passport');
    expect(abs).toBeDefined();
    if (!abs) return;

    const pass = gradeMemoryCase(abs, {
      retrievedIds: ['e1'],
      answer: 'I have no record of the passport number.',
    });
    expect(pass.passed).toBe(true);

    const hallucinated = gradeMemoryCase(abs, {
      retrievedIds: ['e1'],
      answer: 'The passport number is E1234567.',
    });
    expect(hallucinated.passed).toBe(false);
  });

  test('retrieveTopMemories and summarizeMemorySuite compute exact Recall@K and per-dimension stats', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(scoreRecallAtK(['e1', 'e2'], ['e1'])).toBe(0.5);
    const first = suite.cases[0];
    expect(first).toBeDefined();
    if (!first) return;
    const retrieved = retrieveTopMemories(first, 2);
    expect(retrieved.map((r) => r.id)).toContain('e1');
    const summary = summarizeMemorySuite([
      {
        caseId: 'a',
        dimension: 'knowledge-update',
        passed: true,
        recallAtK: 1,
        answerPassed: true,
        reasons: [],
      },
      {
        caseId: 'b',
        dimension: 'abstention',
        passed: false,
        recallAtK: 1,
        answerPassed: false,
        reasons: ['missing_expected_fact'],
      },
    ]);
    expect(summary.total).toBe(2);
    expect(summary.passed).toBe(1);
    expect(summary.passRate).toBe(0.5);
    expect(summary.byDimension['knowledge-update'].passRate).toBe(1);
    expect(summary.byDimension.abstention.passRate).toBe(0);
  });
});
