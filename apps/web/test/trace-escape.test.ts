import { expect, test } from 'vitest';
import { closesTraceOnEscape } from '../src/runs/trace-nav.js';

const idle = {
  key: 'Escape',
  defaultPrevented: false,
  editable: false,
  surfaceOpen: false,
};

test('Escape closes the trace only from the conversation with nothing else open', () => {
  expect(closesTraceOnEscape(idle)).toBe(true);
  expect(closesTraceOnEscape({ ...idle, key: 'Enter' })).toBe(false);
  expect(closesTraceOnEscape({ ...idle, defaultPrevented: true })).toBe(false);
  expect(closesTraceOnEscape({ ...idle, editable: true })).toBe(false);
  expect(closesTraceOnEscape({ ...idle, surfaceOpen: true })).toBe(false);
});
