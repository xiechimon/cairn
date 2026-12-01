import { conversationWipRef } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { stepPushRefAllowed } from '../src/lib/receive-pack-commands.js';

describe('hosted repo WIP ref receive-pack permissions (R3)', () => {
  test('allows a step to create, force-update, and delete its own conversation WIP ref while blocking foreign WIP refs', () => {
    const wipRef = conversationWipRef('build-own-1');
    const foreignWipRef = conversationWipRef('build-other-2');
    const oidA = 'a'.repeat(40);
    const oidB = 'b'.repeat(40);
    const zero = '0'.repeat(40);

    expect(
      stepPushRefAllowed(
        { oldOid: zero, newOid: oidA, ref: wipRef },
        'cairn/conv-build-own-1',
        wipRef,
      ),
    ).toBe(true);
    expect(
      stepPushRefAllowed(
        { oldOid: oidA, newOid: oidB, ref: wipRef },
        'cairn/conv-build-own-1',
        wipRef,
      ),
    ).toBe(true);
    expect(
      stepPushRefAllowed(
        { oldOid: oidA, newOid: zero, ref: wipRef },
        'cairn/conv-build-own-1',
        wipRef,
      ),
    ).toBe(true);

    expect(
      stepPushRefAllowed(
        { oldOid: zero, newOid: oidA, ref: foreignWipRef },
        'cairn/conv-build-own-1',
        wipRef,
      ),
    ).toBe(false);
    expect(
      stepPushRefAllowed(
        { oldOid: zero, newOid: oidA, ref: 'refs/heads/main' },
        'cairn/conv-build-own-1',
        wipRef,
      ),
    ).toBe(false);
    expect(
      stepPushRefAllowed({ oldOid: oidA, newOid: zero, ref: wipRef }, 'cairn/conv-build-own-1'),
    ).toBe(false);
  });
});
