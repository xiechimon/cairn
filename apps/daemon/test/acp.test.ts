import { isBackendRuntimeId, MACHINE_RUNTIMES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { antigravityAcpErrorMessage, mapAcpUpdate } from '../src/backend/acp.js';

describe('ACP bridge', () => {
  test('antigravity missing spawn binary yields an install hint', () => {
    expect(antigravityAcpErrorMessage(new Error('spawn agy ENOENT'), 'spawn agy ENOENT')).toContain(
      'Antigravity executable not found',
    );
  });

  test('gemini is retired from backend runtime vocabulary; unknown provider stays pi', async () => {
    expect(isBackendRuntimeId('gemini')).toBe(false);
    expect(isBackendRuntimeId('unknown-provider')).toBe(false);
    expect(MACHINE_RUNTIMES).not.toContain('gemini');
  });

  test('cancellation error maps to message_stop', () => {
    expect(mapAcpUpdate({ kind: 'cancelled' })).toEqual({
      type: 'message_stop',
      message: { role: 'assistant', content: '' },
    });
  });
});
