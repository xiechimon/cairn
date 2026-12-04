import * as os from 'node:os';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { team as teamTable, user as userTable } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { bootServer, req } from './helpers.js';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, userInfo: vi.fn(actual.userInfo) };
});

describe('retire single-user default team name', () => {
  afterEach(() => vi.resetAllMocks());

  test('fresh database seeds neutral team name regardless of OS username or Owner fallback', async () => {
    const actual = os.userInfo();
    vi.mocked(os.userInfo).mockReturnValue({ ...actual, username: 'alice-dev' });
    const s = bootServer();
    try {
      expect(s.team.name).toBe('Cairn');
      expect(s.db.select().from(teamTable).get()?.name).toBe('Cairn');
      const teamsRes = await req(s.app, 'GET', '/api/teams');
      expect(teamsRes.status).toBe(200);
      expect(await teamsRes.json()).toMatchObject([{ id: s.team.id, name: 'Cairn' }]);
      const bootstrapRes = await req(s.app, 'GET', '/api/bootstrap');
      expect(bootstrapRes.status).toBe(200);
      expect(await bootstrapRes.json()).toMatchObject({
        teams: [{ id: s.team.id, name: 'Cairn' }],
      });
    } finally {
      s.dispose();
    }

    vi.mocked(os.userInfo).mockImplementation(() => {
      throw new Error('OS identity unavailable');
    });
    const fallbackServer = bootServer();
    try {
      expect(fallbackServer.team.name).toBe('Cairn');
      expect(fallbackServer.user.displayName).toBe('Owner');
    } finally {
      fallbackServer.dispose();
    }
  });

  test.each(["Owner's team", "alice-dev's team", "ian's team"])(
    'startup upgrades legacy default team name %s to Cairn and stays idempotent',
    async (legacyTeamName) => {
      const s = bootServer();
      try {
        s.db.update(userTable).set({ displayName: 'Owner' }).run();
        s.db.update(teamTable).set({ name: legacyTeamName }).run();
        vi.mocked(os.userInfo).mockReturnValue({ ...os.userInfo(), username: 'ian' });

        const migrated = seed(s.db);
        expect(migrated.team.name).toBe('Cairn');
        expect(migrated.user.displayName).toBe('ian');
        expect(s.db.select().from(teamTable).get()?.name).toBe('Cairn');

        const second = seed(s.db);
        expect(second.team.name).toBe('Cairn');
        const restarted = bootServer({ db: s.db });
        try {
          const res = await req(restarted.app, 'GET', '/api/teams');
          expect(res.status).toBe(200);
          expect(await res.json()).toMatchObject([{ id: s.team.id, name: 'Cairn' }]);
        } finally {
          restarted.dispose();
        }
      } finally {
        s.dispose();
      }
    },
  );

  test('startup preserves custom non-default team names', () => {
    const s = bootServer();
    try {
      s.db.update(teamTable).set({ name: 'Private Lab' }).run();
      expect(seed(s.db).team.name).toBe('Private Lab');
    } finally {
      s.dispose();
    }
  });
});
