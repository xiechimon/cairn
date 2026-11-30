import { expect, test } from 'vitest';
import { homeMachineRejectReason } from '../src/services/dispatch-eligibility.js';

const selectedModel = { provider: 'claude-code', modelId: 'selected' };

test.each([
  null,
  { installed: false, hostname: 'test', models: [{ id: 'selected', name: 'Selected' }] },
  { installed: true, hostname: 'test', models: [] },
])('home gate rejects unavailable selected Claude model with report %j', (report) => {
  const home = {
    name: 'test',
    capabilities: null,
    claudeCodeReport: report,
  };
  expect(homeMachineRejectReason(home, selectedModel)).not.toBeNull();
});

test('home gate follows the model catalog liveness decision', () => {
  const catalog = [{ id: 'selected', liveness: 'dead' as const }];
  const home = {
    name: 'test',
    capabilities: null,
    claudeCodeReport: {
      installed: true,
      hostname: 'test',
      models: [{ id: 'selected', name: 'Selected' }],
    },
  };
  expect(homeMachineRejectReason(home, selectedModel, catalog)).not.toBeNull();
});

test('an available selected Claude model passes the home gate', () => {
  const home = {
    name: 'test',
    capabilities: null,
    claudeCodeReport: {
      installed: true,
      hostname: 'test',
      models: [{ id: 'selected', name: 'Selected' }],
    },
  };
  expect(homeMachineRejectReason(home, selectedModel)).toBeNull();
});
