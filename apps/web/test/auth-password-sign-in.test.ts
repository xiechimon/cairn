import { afterEach, describe, expect, test, vi } from 'vitest';
import * as auth from '../src/api/auth.js';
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

describe('an explicit sign-in outranks a session check sent before it', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test.each([
    ['password', '/api/auth/password', 204, (a: typeof auth) => a.signInWithPassword('pw')],
    ['Clerk token', '/api/auth/clerk', 200, (a: typeof auth) => a.signInWithClerkToken('tok')],
  ] as const)('%s: the late 401 of the earlier check does not reopen the gate', async (_name, path, status, signIn) => {
    vi.stubGlobal('window', { location: new URL('http://localhost/app'), history: { replaceState: vi.fn() } });
    vi.stubGlobal('navigator', {});
    let answerStaleCheck: (response: Response) => void = () => {};
    let sessionChecks = 0;
    let signedIn = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === path) {
        signedIn = true;
        return new Response(null, { status });
      }
      if (url === '/api/auth/session') {
        sessionChecks += 1;
        if (sessionChecks === 2)
          return new Promise<Response>((resolve) => {
            answerStaleCheck = resolve;
          });
        return new Response(null, { status: signedIn ? 204 : 401 });
      }
      return new Response(null, { status: signedIn ? 200 : 401 });
    });
    await auth.fetchWithSession('/api/projects');
    expect(auth.authSnapshot().gateOpen).toBe(true);
    const pending = auth.fetchWithSession('/api/teams');
    await vi.waitFor(() => expect(sessionChecks).toBe(2));
    expect(await signIn(auth)).toBe('ok');
    expect(auth.authSnapshot().gateOpen).toBe(false);
    answerStaleCheck(new Response(null, { status: 401 }));
    expect((await pending).status).toBe(200);
    expect(auth.authSnapshot().gateOpen).toBe(false);
  });
});

test('a password sign-in during a pairing redeem leaves no gate stuck on connecting', async () => {
  vi.stubGlobal('window', { location: new URL('http://localhost/app'), history: { replaceState: vi.fn() } });
  vi.stubGlobal('navigator', {});
  let answerPair: (response: Response) => void = () => {};
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/api/remote/pair')
      return new Promise<Response>((resolve) => {
        answerPair = resolve;
      });
    if (url === '/api/auth/password') return new Response(null, { status: 204 });
    return new Response(null, { status: 204 });
  });
  const redeem = auth.redeemPairingCode('ABCD1234');
  await vi.waitFor(() => expect(auth.authSnapshot().pairing).toBe(true));
  expect(await auth.signInWithPassword('pw')).toBe('ok');
  answerPair(new Response(null, { status: 400 }));
  await redeem;
  expect(auth.authSnapshot()).toMatchObject({ gateOpen: false, retrying: false });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
