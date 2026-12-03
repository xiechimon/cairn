import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { startCoordinator } from '../src/coordinator/index.js';
import { skillLearningEvent, skillState } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { recordSkillUses, sweepSkillLifecycle } from '../src/services/skill-lifecycle.js';
import { updateLocalSkill } from '../src/services/skills.js';
import { bootServer, req, type TestServer } from './helpers.js';

const DAY = 24 * 60 * 60_000;
let s: TestServer;

afterEach(() => s?.dispose());

function skillMd(id: string, body: string): string {
  return `---\nname: ${id}\ndescription: ${id} procedure\n---\n\n${body}\n`;
}

function writeSkill(id: string, body = '1. One.\n2. Two.'): void {
  mkdirSync(join(s.skillsDir, id), { recursive: true });
  writeFileSync(join(s.skillsDir, id, 'SKILL.md'), skillMd(id, body));
}

function learnedLongAgo(id: string, at: number): void {
  writeSkill(id);
  s.db
    .insert(skillLearningEvent)
    .values({
      id: newRecordId(),
      teamId: s.team.id,
      projectId: null,
      status: 'applied',
      action: 'create',
      skillId: id,
      summary: 'learned',
      createdContent: skillMd(id, '1. One.\n2. Two.'),
      reviewedMessageAt: at,
      createdAt: at,
    })
    .run();
  s.db.insert(skillState).values({ skillId: id, trackedSince: at }).run();
}

describe('skill lifecycle routes', () => {
  test('lock shows on the skill list, does not stop a person editing, and 404s for an unknown skill', async () => {
    s = bootServer();
    writeSkill('tuned');
    const missing = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/nope/lock`, {
      locked: true,
    });
    expect(missing.status).toBe(404);

    const locked = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/tuned/lock`, {
      locked: true,
    });
    expect(locked.status).toBe(200);
    const list = (await (await req(s.app, 'GET', '/api/skills')).json()) as {
      id: string;
      lifecycle?: { locked: boolean; managed: boolean };
    }[];
    expect(list.find((skill) => skill.id === 'tuned')?.lifecycle).toMatchObject({
      locked: true,
      managed: false,
    });

    const edit = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/tuned`, {
      name: 'tuned',
      description: 'tuned procedure',
      files: [{ path: 'SKILL.md', content: skillMd('tuned', '1. Edited.\n2. By hand.') }],
    });
    expect(edit.status).toBe(200);
    expect(readFileSync(join(s.skillsDir, 'tuned', 'SKILL.md'), 'utf8')).toContain('Edited');

    const unlocked = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/tuned/lock`, {
      locked: false,
    });
    expect(unlocked.status).toBe(200);
  });

  test('renaming a locked skill in Settings keeps it locked and keeps its use count', async () => {
    s = bootServer();
    writeSkill('tuned');
    await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/tuned/lock`, { locked: true });
    recordSkillUses(s.db, ['tuned'], Date.now());

    const renamed = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/tuned`, {
      name: 'tuned-v2',
      description: 'tuned-v2 procedure',
      files: [{ path: 'SKILL.md', content: skillMd('tuned-v2', '1. One.\n2. Two.') }],
    });
    expect(renamed.status).toBe(200);

    const list = (await (await req(s.app, 'GET', '/api/skills')).json()) as {
      id: string;
      lifecycle?: { locked: boolean; useCount: number };
    }[];
    expect(list.map((skill) => skill.id)).toEqual(['tuned-v2']);
    expect(list[0]?.lifecycle).toMatchObject({ locked: true, useCount: 1 });
    expect(s.db.select().from(skillState).all()).toEqual([
      expect.objectContaining({ skillId: 'tuned-v2', locked: true }),
    ]);
    expect(() =>
      updateLocalSkill(
        { db: s.db, skillsDir: s.skillsDir, teamId: s.team.id, actor: { type: 'agent', id: 'a' } },
        'tuned-v2',
        {
          name: 'tuned-v2',
          description: 'tuned-v2 procedure',
          files: [{ path: 'SKILL.md', content: skillMd('tuned-v2', '1. Changed by an agent.') }],
        },
      ),
    ).toThrow('locked by the user');
    expect(readFileSync(join(s.skillsDir, 'tuned', 'SKILL.md'), 'utf8')).toContain('1. One.');
  });

  test('renaming a skill onto the name of an archived one is refused and changes nothing', async () => {
    s = bootServer();
    const t0 = Date.now() - 200 * DAY;
    learnedLongAgo('parked', t0);
    expect(sweepSkillLifecycle(s.db, s.skillsDir, Date.now())).toEqual(['parked']);
    writeSkill('other');

    const renamed = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/other`, {
      name: 'parked',
      description: 'parked procedure',
      files: [{ path: 'SKILL.md', content: skillMd('parked', '1. Mine.') }],
    });
    expect(renamed.status).toBe(409);
    expect(readFileSync(join(s.skillsDir, 'other', 'SKILL.md'), 'utf8')).toContain('name: other');
    const archived = (await (
      await req(s.app, 'GET', `/api/teams/${s.team.id}/archived-skills`)
    ).json()) as { id: string }[];
    expect(archived.map((skill) => skill.id)).toEqual(['parked']);
  });

  test('archived skills are listed and restore refuses while an active skill has the same name', async () => {
    s = bootServer();
    const t0 = Date.now() - 200 * DAY;
    writeSkill('old-notes');
    s.db
      .insert(skillLearningEvent)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        projectId: null,
        status: 'applied',
        action: 'create',
        skillId: 'old-notes',
        summary: 'learned',
        createdContent: skillMd('old-notes', '1. One.\n2. Two.'),
        reviewedMessageAt: t0,
        createdAt: t0,
      })
      .run();
    sweepSkillLifecycle(s.db, s.skillsDir, t0);
    expect(sweepSkillLifecycle(s.db, s.skillsDir, Date.now())).toEqual(['old-notes']);

    const archived = (await (
      await req(s.app, 'GET', `/api/teams/${s.team.id}/archived-skills`)
    ).json()) as { id: string; description: string | null }[];
    expect(archived).toEqual([
      expect.objectContaining({ id: 'old-notes', description: 'old-notes procedure' }),
    ]);

    writeSkill('old-notes', '1. A new one.\n2. Written later.');
    const clash = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/archived-skills/old-notes/restore`,
    );
    expect(clash.status).toBe(409);

    const missing = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/archived-skills/nope/restore`,
    );
    expect(missing.status).toBe(404);
  });

  test('the Coordinator tick sweeps at most once per day', async () => {
    s = bootServer();
    let clock = Date.now();
    learnedLongAgo('first-old', clock - 200 * DAY);
    const storageDir = makeTestTempDir('skill-sweep-');
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        convHub: s.convHub,
      },
      storageDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      tickMs: 3_600_000,
      now: () => clock,
    });
    try {
      await coordinator.idle();
      expect(existsSync(join(s.skillsDir, '.archive', 'first-old'))).toBe(true);

      learnedLongAgo('second-old', clock - 200 * DAY);
      clock += 60 * 60_000;
      coordinator.tick();
      await coordinator.idle();
      expect(existsSync(join(s.skillsDir, 'second-old', 'SKILL.md'))).toBe(true);

      clock += DAY;
      coordinator.tick();
      await coordinator.idle();
      expect(existsSync(join(s.skillsDir, '.archive', 'second-old'))).toBe(true);
    } finally {
      await coordinator.close();
      releaseTestTempDir(storageDir);
    }
  });
});
