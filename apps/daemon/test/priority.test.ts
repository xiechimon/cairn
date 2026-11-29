import { expect, test } from 'vitest';
import { RUNNER_NICE, yieldToServer } from '../src/priority.js';

test('the runner lowers its own priority so the server keeps the machine', () => {
  const calls: [number, number][] = [];
  yieldToServer((pid, priority) => calls.push([pid, priority]));
  expect(calls).toEqual([[0, RUNNER_NICE]]);
  expect(RUNNER_NICE).toBeGreaterThan(0);
});

test('a host that refuses the priority change still starts the runner', () => {
  expect(() =>
    yieldToServer(() => {
      throw new Error('EPERM');
    }),
  ).not.toThrow();
});
