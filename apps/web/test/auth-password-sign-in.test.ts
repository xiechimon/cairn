import { afterEach, describe, expect, test, vi } from 'vitest';
import { authSnapshot, signInWithPassword } from '../src/api/auth.js';

describe('signInWithPassword', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('posts the password to the server and maps each answer to what the gate shows', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await signInWithPassword('wrong one')).toBe('wrong-password');
    const [path, init] = fetchMock.mock.calls[0] ?? [];
    expect(path).toBe('/api/auth/password');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ password: 'wrong one' });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect(await signInWithPassword('again')).toBe('rate-limited');

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect(await signInWithPassword('anything')).toBe('not-set');

    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await signInWithPassword('anything')).toBe('unavailable');

    const before = authSnapshot().generation;
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await signInWithPassword('correct horse battery')).toBe('ok');
    expect(authSnapshot().gateOpen).toBe(false);
    expect(authSnapshot().generation).toBeGreaterThan(before);
  });
});
