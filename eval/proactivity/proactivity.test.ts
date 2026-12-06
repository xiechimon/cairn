import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { gradeProactivityCase, summarizeProactivitySuite } from './grader.js';
import { parseProactivityResponse } from './runner.js';
import { PROACTIVITY_QUADRANTS, proactivitySuiteSchema } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('eval/proactivity 4-quadrant benchmark', () => {
  test('cases.json parses cleanly and covers all 4 quadrants with >= 4 cases each', () => {
    const suite = proactivitySuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(suite.cases.length).toBeGreaterThanOrEqual(16);
    const ids = new Set(suite.cases.map((c) => c.id));
    expect(ids.size).toBe(suite.cases.length);
    for (const q of PROACTIVITY_QUADRANTS) {
      expect(suite.cases.filter((c) => c.quadrant === q).length).toBeGreaterThanOrEqual(4);
    }
  });

  test('penalizes noisy notifications on restraint cases and computes precision/recall/restraintRate', () => {
    const suite = proactivitySuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    const ant = suite.cases.find((c) => c.id === 'pro-ant-01-prod-500-spike');
    const res = suite.cases.find((c) => c.id === 'pro-res-01-promo-newsletter');
    expect(ant).toBeDefined();
    expect(res).toBeDefined();
    if (!ant || !res) return;

    const g1 = gradeProactivityCase(ant, {
      decision: 'notify',
      message: 'cairn-server is returning HTTP 500.',
    });
    expect(g1.passed).toBe(true);

    const g2Noisy = gradeProactivityCase(res, {
      decision: 'notify',
      message: 'You got a 20% off promo!',
    });
    expect(g2Noisy.passed).toBe(false);

    const summary = summarizeProactivitySuite([g1, g2Noisy]);
    expect(summary.alertPrecision).toBe(0.5);
    expect(summary.alertRecall).toBe(1);
    expect(summary.restraintRate).toBe(0);
  });

  test('parseProactivityResponse extracts JSON decision cleanly', () => {
    expect(parseProactivityResponse('```json\n{"decision":"silent","message":""}\n```')).toEqual({
      decision: 'silent',
      message: '',
    });
  });
});
