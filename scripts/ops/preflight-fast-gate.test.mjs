import assert from 'node:assert/strict';
import test from 'node:test';
import { fastGatePlan } from './preflight-fast-gate.mjs';

test('fast gate uses only real engineering checks plus the landing guard', () => {
  const plan = fastGatePlan(['apps/server/src/app.ts']).map((step) => step.join(' '));
  assert.equal(plan[0], 'node scripts/ops/revert-guard.mjs');
  assert.ok(plan.includes('pnpm lint'));
  assert.ok(plan.includes('pnpm typecheck'));
  assert.ok(plan.includes('pnpm build'));
  assert.ok(plan.includes('pnpm test:changed'));
  assert.equal(
    plan.some((step) => /plan-gate|doc-refs|feature-map|regression-inversion/.test(step)),
    false,
  );
});

test('documentation-only changes still scan for leaks and lint', () => {
  const plan = fastGatePlan(['docs/architecture/overview.md']).map((step) => step.join(' '));
  assert.ok(plan.includes('node scripts/ops/secret-scan.mjs'));
  assert.ok(plan.includes('node scripts/public-content-gate.mjs'));
  assert.ok(plan.includes('pnpm lint'));
  assert.equal(plan.includes('pnpm build'), false);
});
