import { afterEach, expect, expectTypeOf, test, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { openMemoryDb } from '../src/db/client.js';
import type {
  githubComment,
  githubCreateCommitStatus,
  githubMergePull,
  githubReplyReviewThread,
  githubResolveReviewThread,
} from '../src/lib/github.js';
import type {
  githubSetPullDraft,
  githubSetReviewHoldLabel,
} from '../src/lib/github-review-findings.js';
import type { AppToken, AutonomousToken, UserToken } from '../src/lib/github-token.js';
import * as app from '../src/services/github-app-token.js';
import { autonomousToken, githubReadToken } from '../src/services/github-autonomous-token.js';
import * as connection from '../src/services/github-connection.js';

const repo = { owner: 'octo', repo: 'alpha' };
afterEach(() => vi.restoreAllMocks());

test('each resolver requests the narrowest policy for its use', async () => {
  const db = openMemoryDb();
  const provider = vi.spyOn(app, 'appTokenOrNull').mockResolvedValue('fake-app' as AppToken);
  await githubReadToken({ db }, 'team', repo);
  await autonomousToken({ db }, 'team', repo);
  expect(provider.mock.calls.map((call) => call[4])).toEqual(['server-read', 'server-write']);
});

test('autonomous resolver prefers App and records only safe fallback context', async () => {
  const db = openMemoryDb();
  const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const user = vi.spyOn(connection, 'userTokenOrNull').mockResolvedValue('fake-user' as UserToken);
  const provider = vi.spyOn(app, 'appTokenOrNull').mockResolvedValue('fake-app' as AppToken);
  const deps = { db };
  expect(await autonomousToken(deps, 'team', repo)).toBe('fake-app');
  expect(user).not.toHaveBeenCalled();
  provider.mockImplementation(async (input) => {
    input.onReason?.({ ...repo, reason: 'repo-not-installed' });
    return null;
  });
  expect(await autonomousToken(deps, 'team', repo)).toBe('fake-user');
  expect(log).toHaveBeenCalledWith(
    'github write unattributed',
    expect.objectContaining({
      ...repo,
      reason: 'repo-not-installed',
      callSite: expect.any(String),
    }),
  );
  expect(JSON.stringify(log.mock.calls).includes('fake-user')).toBe(false);
  user.mockResolvedValue(null);
  expect(await autonomousToken(deps, 'team', repo)).toBeNull();
});

test('write signatures reject unbranded strings and merge rejects App identity', () => {
  expectTypeOf<AppToken>().not.toExtend<Parameters<typeof githubMergePull>[1]>();
  expectTypeOf<UserToken>().toExtend<Parameters<typeof githubMergePull>[1]>();
  expectTypeOf<string>().not.toExtend<Parameters<typeof githubSetPullDraft>[1]>();
  expectTypeOf<string>().not.toExtend<Parameters<typeof githubSetReviewHoldLabel>[1]>();
  expectTypeOf<string>().not.toExtend<Parameters<typeof githubCreateCommitStatus>[1]>();
  expectTypeOf<string>().not.toExtend<Parameters<typeof githubReplyReviewThread>[1]>();
  expectTypeOf<string>().not.toExtend<Parameters<typeof githubResolveReviewThread>[1]>();
  expectTypeOf<string>().not.toExtend<Parameters<typeof githubComment>[1]>();
  expectTypeOf<AutonomousToken>().toExtend<Parameters<typeof githubReplyReviewThread>[1]>();
  expectTypeOf<AutonomousToken>().toExtend<Parameters<typeof githubResolveReviewThread>[1]>();
  expectTypeOf<AutonomousToken>().toExtend<Parameters<typeof githubComment>[1]>();
  expectTypeOf<AutonomousToken>().toExtend<Parameters<typeof githubSetPullDraft>[1]>();
  expectTypeOf<AutonomousToken>().toExtend<Parameters<typeof githubSetReviewHoldLabel>[1]>();
  expectTypeOf<AutonomousToken>().toExtend<Parameters<typeof githubCreateCommitStatus>[1]>();
});

test.each([autonomousToken, githubReadToken])(
  'resolved config socket is used and explicit null overrides environment: %s',
  async (resolve) => {
    const db = openMemoryDb();
    vi.stubEnv('CAIRN_APP_TOKEN_SOCKET', '/environment.sock');
    vi.stubEnv('CAIRN_GITHUB_APP_SLUG', 'cairnwright');
    vi.stubEnv('CAIRN_GITHUB_APP_BOT_ID', '347615582');
    const provider = vi.spyOn(app, 'appTokenOrNull').mockResolvedValue('fake-app' as AppToken);
    try {
      const config = loadConfig({ authToken: null, githubAppTokenSocket: '/config.sock' });
      await resolve({ db, githubAppTokenSocket: config.githubAppTokenSocket }, 'team', repo);
      expect(provider.mock.calls.at(-1)?.[0].config.githubAppTokenSocket).toBe('/config.sock');
      await resolve({ db, githubAppTokenSocket: null }, 'team', repo);
      expect(provider.mock.calls.at(-1)?.[0].config.githubAppTokenSocket).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
