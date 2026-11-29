import { afterEach, describe, expect, test, vi } from 'vitest';
import { normalizeOwnerTokenInput, signInWithOwnerToken } from '../src/api/auth.js';

describe('signInWithOwnerToken', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('normalizes pasted token files, env assignments, and quotes', () => {
    expect(normalizeOwnerTokenInput('  raw-token-123  \n')).toBe('raw-token-123');
    expect(normalizeOwnerTokenInput('# Cairn owner token\nCAIRN_TOKEN="tok_abc"\n')).toBe(
      'tok_abc',
    );
    expect(normalizeOwnerTokenInput("export CAIRN_TOKEN='tok_xyz'")).toBe('tok_xyz');
    expect(normalizeOwnerTokenInput('synthetic token+&=%#')).toBe('synthetic token+&=%#');
  });

  test('maps 403 owner-channel-required distinctly from invalid tokens', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: 'owner channel required', code: 'owner-channel-required' }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(await signInWithOwnerToken('valid-token')).toBe('owner-channel-required');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'access token required' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(await signInWithOwnerToken('device-token')).toBe('invalid');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await signInWithOwnerToken('wrong-token')).toBe('invalid');
  });
});
