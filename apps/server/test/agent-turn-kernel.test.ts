import { describe, expect, test } from 'vitest';
import { agentTurnKind } from '../src/services/agent-turn-kernel.js';

describe('agent-turn-kernel', () => {
  test('classifies coordinator and task turns uniformly', () => {
    expect(agentTurnKind({ kind: 'chief', buildId: 'chief-thread-1' })).toBe('coordinator');
    expect(agentTurnKind({ kind: 'chief', buildId: 'build-1' })).toBe('task');
    expect(agentTurnKind({ kind: 'build', buildId: 'build-1' })).toBe('task');
  });
});
