import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { skillAudit, skillLearningEvent, skillState } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  listArchivedSkills,
  recordSkillUses,
  restoreArchivedSkill,
  SKILL_ARCHIVE_AFTER_MS,
  SKILL_STALE_AFTER_MS,
  setSkillLocked,
  skillLifecycles,
  sweepSkillLifecycle,
} from '../src/services/skill-lifecycle.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  scanLocalSkills,
  updateLocalSkill,
} from '../src/services/skills.js';
import { H, registerChiefHarness, relay } from './chief-harness.js';

registerChiefHarness();

const DAY = 24 * 60 * 60_000;
const T0 = Date.UTC(2026, 0, 1);

function entry(id: string, body = '1. First step.\n2. Second step.\n'): string {
  return `---\nname: ${id}\ndescription: ${id} procedure\n---\n\n${body}`;
}

function writeSkill(id: string, body?: string): void {
  mkdirSync(join(H.s.skillsDir, id), { recursive: true });
  writeFileSync(join(H.s.skillsDir, id, 'SKILL.md'), entry(id, body));
}

function reviewWrote(
  id: string,
  at: number,
  change: { action: 'create' | 'update'; previous: string | null; body?: string },
  status: 'applied' | 'undone' = 'applied',
): void {
  writeSkill(id, change.body);
  H.s.db
    .insert(skillLearningEvent)
    .values({
      id: newRecordId(),
      teamId: H.s.team.id,
      projectId: null,
      status,
      action: change.action,
      skillId: id,
      summary: 'learned',
      previousContent: change.previous,
      createdContent: entry(id, change.body),
      reviewedMessageAt: at,
      createdAt: at,
      undoneAt: status === 'undone' ? at : null,
    })
    .run();
  H.s.db
    .insert(skillAudit)
    .values({
      id: newRecordId(),
      skillId: id,
      actorType: 'agent',
      actorId: 'agent-1',
      action: change.action,
      bytes: 10,
      createdAt: at,
    })
    .run();
}

function learned(id: string, at: number, status: 'applied' | 'undone' = 'applied'): void {
  reviewWrote(id, at, { action: 'create', previous: null }, status);
}

function ids(): string[] {
  return scanLocalSkills(H.s.skillsDir).map((skill) => skill.id);
}

function life(id: string, now: number) {
  return skillLifecycles(H.s.db, scanLocalSkills(H.s.skillsDir), now).get(id);
}

const member = { type: 'member' as const, id: 'u' };

describe('skill lifecycle sweep', () => {
  test('a learned skill older than the archive window is not archived on the first sweep after upgrade', () => {
    learned('old-deploy', T0 - 200 * DAY);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0)).toEqual([]);
    expect(ids()).toContain('old-deploy');
    expect(life('old-deploy', T0)?.staleSince).toBeNull();
  });

  test('stale after 30 days without use, archived after 90, then restored with a fresh clock', () => {
    learned('deploy-notes', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);

    const at40 = T0 + 40 * DAY;
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, at40)).toEqual([]);
    expect(life('deploy-notes', at40)).toMatchObject({
      managed: true,
      staleSince: T0 + SKILL_STALE_AFTER_MS,
      archivesAt: T0 + SKILL_ARCHIVE_AFTER_MS,
    });

    const at91 = T0 + 91 * DAY;
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, at91)).toEqual(['deploy-notes']);
    expect(ids()).not.toContain('deploy-notes');
    expect(existsSync(join(H.s.skillsDir, '.archive', 'deploy-notes', 'SKILL.md'))).toBe(true);
    expect(listArchivedSkills(H.s.db, H.s.skillsDir).map((skill) => skill.id)).toEqual([
      'deploy-notes',
    ]);

    restoreArchivedSkill(H.s.db, H.s.skillsDir, 'deploy-notes', at91);
    expect(ids()).toContain('deploy-notes');
    expect(listArchivedSkills(H.s.db, H.s.skillsDir)).toEqual([]);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, at91 + DAY)).toEqual([]);
  });

  test('a use or an update by the review restarts the clock', () => {
    learned('used-skill', T0);
    learned('reviewed-skill', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    reviewWrote('reviewed-skill', T0 + 80 * DAY, {
      action: 'update',
      previous: entry('reviewed-skill'),
      body: '1. Rewritten by the review.\n',
    });
    recordSkillUses(H.s.db, ['used-skill'], T0 + 80 * DAY);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 100 * DAY)).toEqual([]);
    expect(ids()).toEqual(expect.arrayContaining(['used-skill', 'reviewed-skill']));
    expect(life('reviewed-skill', T0 + 100 * DAY)).toMatchObject({
      managed: true,
      archivesAt: T0 + 80 * DAY + SKILL_ARCHIVE_AFTER_MS,
    });
  });

  test('a learned skill a person edits in Settings is theirs from then on: never stale, never archived', () => {
    learned('tuned', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    updateLocalSkill(
      { db: H.s.db, skillsDir: H.s.skillsDir, teamId: H.s.team.id, actor: member },
      'tuned',
      {
        name: 'tuned',
        description: 'tuned procedure',
        files: [{ path: 'SKILL.md', content: entry('tuned', '1. My own wording.\n') }],
      },
    );
    expect(life('tuned', T0 + 2000 * DAY)).toMatchObject({
      managed: false,
      staleSince: null,
      archivesAt: null,
    });
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 2000 * DAY)).toEqual([]);
  });

  test('a learned skill removed from the folder and written again by hand is never archived', () => {
    learned('notes', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    rmSync(join(H.s.skillsDir, 'notes'), { recursive: true });
    writeSkill('notes', '1. Written by hand.\n');
    expect(life('notes', T0 + 2000 * DAY)).toMatchObject({ managed: false, archivesAt: null });
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 2000 * DAY)).toEqual([]);
    expect(ids()).toContain('notes');
  });

  test('a review update on top of a hand edit does not make the skill learned again', () => {
    learned('mixed', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    writeSkill('mixed', '1. Edited by hand on disk.\n');
    reviewWrote('mixed', T0 + 10 * DAY, {
      action: 'update',
      previous: entry('mixed', '1. Edited by hand on disk.\n'),
      body: '1. Edited by hand on disk.\n2. Added by the review.\n',
    });
    expect(life('mixed', T0 + 2000 * DAY)).toMatchObject({ managed: false, archivesAt: null });
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 2000 * DAY)).toEqual([]);
  });

  test('a hand-made skill under the name of an archived learned one is never archived, and the archived copy stays reachable', () => {
    learned('deploy-notes', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 91 * DAY)).toEqual(['deploy-notes']);
    writeSkill('deploy-notes');
    expect(life('deploy-notes', T0 + 92 * DAY)).toMatchObject({ managed: false, archivesAt: null });
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 2000 * DAY)).toEqual([]);
    expect(ids()).toContain('deploy-notes');
    expect(readdirSync(join(H.s.skillsDir, '.archive'))).toEqual(['deploy-notes']);
    expect(listArchivedSkills(H.s.db, H.s.skillsDir).map((skill) => skill.id)).toEqual([
      'deploy-notes',
    ]);
  });

  test('locked, hand-written and undone skills are never archived', () => {
    learned('locked-skill', T0);
    learned('undone-skill', T0, 'undone');
    writeSkill('hand-written');
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    setSkillLocked(H.s.db, H.s.skillsDir, 'locked-skill', true, T0);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 200 * DAY)).toEqual([]);
    expect(life('locked-skill', T0 + 200 * DAY)).toMatchObject({ locked: true, staleSince: null });
    expect(life('hand-written', T0 + 200 * DAY)).toMatchObject({
      managed: false,
      archivesAt: null,
    });
  });

  test('an archive name already taken gets a suffix and restores under the original name', () => {
    learned('twice', T0);
    mkdirSync(join(H.s.skillsDir, '.archive', 'twice'), { recursive: true });
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 91 * DAY)).toEqual(['twice']);
    expect(existsSync(join(H.s.skillsDir, '.archive', `twice@${T0 + 91 * DAY}`))).toBe(true);
    restoreArchivedSkill(H.s.db, H.s.skillsDir, 'twice', T0 + 92 * DAY);
    expect(existsSync(join(H.s.skillsDir, 'twice', 'SKILL.md'))).toBe(true);
  });
});

describe('skill lifecycle edges', () => {
  const skillBody = (id: string) => ({
    name: id,
    description: `${id} procedure`,
    files: [
      {
        path: 'SKILL.md',
        content: `---\nname: ${id}\ndescription: ${id} procedure\n---\n\n1. Hand written.\n`,
      },
    ],
  });

  test('unlocking a long-locked learned skill restarts its clock instead of archiving it at once', () => {
    learned('kept-long', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    setSkillLocked(H.s.db, H.s.skillsDir, 'kept-long', true, T0);
    setSkillLocked(H.s.db, H.s.skillsDir, 'kept-long', false, T0 + 200 * DAY);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 201 * DAY)).toEqual([]);
    expect(life('kept-long', T0 + 201 * DAY)?.staleSince).toBeNull();
  });

  test('a skill deleted and written again by hand starts clean: not locked, not managed', async () => {
    learned('reused', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    setSkillLocked(H.s.db, H.s.skillsDir, 'reused', true, T0);
    await deleteLocalSkill(
      {
        db: H.s.db,
        skillsDir: H.s.skillsDir,
        teamId: H.s.team.id,
        skillSourcesPath: join(H.s.skillsDir, '..', 'skill-sources.json'),
        actor: member,
        trash: (path) => {
          rmSync(path, { recursive: true });
          return '/trash/reused';
        },
      },
      'reused',
    );
    createLocalSkill(
      { db: H.s.db, skillsDir: H.s.skillsDir, teamId: H.s.team.id, actor: member },
      skillBody('reused'),
    );
    expect(life('reused', T0 + 200 * DAY)).toMatchObject({
      locked: false,
      managed: false,
      useCount: 0,
    });
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 200 * DAY)).toEqual([]);
  });

  test('creating a skill whose name is archived is refused, so the archived copy stays reachable', () => {
    learned('parked', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 91 * DAY)).toEqual(['parked']);
    let error: unknown;
    try {
      createLocalSkill(
        { db: H.s.db, skillsDir: H.s.skillsDir, teamId: H.s.team.id, actor: member },
        skillBody('parked'),
      );
    } catch (err) {
      error = err;
    }
    expect((error as HttpError).status).toBe(409);
    expect(listArchivedSkills(H.s.db, H.s.skillsDir).map((skill) => skill.id)).toEqual(['parked']);
  });

  test('an archived copy removed from the folder by hand frees its name and leaves no state behind', () => {
    learned('purged', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 91 * DAY)).toEqual(['purged']);
    rmSync(join(H.s.skillsDir, '.archive', 'purged'), { recursive: true });
    createLocalSkill(
      { db: H.s.db, skillsDir: H.s.skillsDir, teamId: H.s.team.id, actor: member },
      skillBody('purged'),
    );
    expect(ids()).toContain('purged');
    const at = Date.now() + 200 * DAY;
    expect(life('purged', at)).toMatchObject({
      managed: false,
      useCount: 0,
      archivesAt: null,
    });
    expect(sweepSkillLifecycle(H.s.db, H.s.skillsDir, at)).toEqual([]);
    expect(listArchivedSkills(H.s.db, H.s.skillsDir)).toEqual([]);
  });

  test('one skill that cannot be archived does not stop the others', () => {
    learned('a-first', T0);
    learned('b-second', T0);
    sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0);
    mkdirSync(join(H.s.skillsDir, '.archive'), { recursive: true });
    writeFileSync(join(H.s.skillsDir, '.archive', 'a-first'), 'a file where a folder goes');
    writeFileSync(join(H.s.skillsDir, '.archive', `a-first@${T0 + 91 * DAY}`), 'also a file');
    expect(() => sweepSkillLifecycle(H.s.db, H.s.skillsDir, T0 + 91 * DAY)).toThrow();
    expect(existsSync(join(H.s.skillsDir, '.archive', 'b-second', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(H.s.skillsDir, 'a-first', 'SKILL.md'))).toBe(true);
    const row = H.s.db
      .select()
      .from(skillState)
      .all()
      .find((r) => r.skillId === 'a-first');
    expect(row?.archivedAt).toBeNull();
  });
});

describe('Coordinator skill tools', () => {
  test('reading SKILL.md through the skills tool counts as a use; a reference file or the list does not', async () => {
    writeSkill('pnpm-filter');
    mkdirSync(join(H.s.skillsDir, 'pnpm-filter', 'references'));
    writeFileSync(join(H.s.skillsDir, 'pnpm-filter', 'references', 'more.md'), 'more');
    await relay('skills', {});
    await relay('skills', { skillId: 'pnpm-filter', path: 'references/more.md' });
    expect(life('pnpm-filter', Date.now())?.useCount).toBe(0);
    await relay('skills', { skillId: 'pnpm-filter' });
    expect(life('pnpm-filter', Date.now())?.useCount).toBe(1);
  });

  test('update_skill on a locked skill is refused with a sentence telling the agent to describe the change', async () => {
    writeSkill('tuned-by-hand');
    setSkillLocked(H.s.db, H.s.skillsDir, 'tuned-by-hand', true, Date.now());
    let error: unknown;
    try {
      await relay('update_skill', {
        skillId: 'tuned-by-hand',
        name: 'tuned-by-hand',
        description: 'tuned-by-hand procedure',
        files: [
          {
            path: 'SKILL.md',
            content:
              '---\nname: tuned-by-hand\ndescription: tuned-by-hand procedure\n---\n\nNew.\n',
          },
        ],
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(409);
    expect((error as HttpError).message).toContain('locked by the user');
    expect(readFileSync(join(H.s.skillsDir, 'tuned-by-hand', 'SKILL.md'), 'utf8')).toContain(
      'First step',
    );
  });

  test('update_skill on a locked skill is refused even when the Coordinator has no agent identity', async () => {
    writeSkill('no-agent-id');
    setSkillLocked(H.s.db, H.s.skillsDir, 'no-agent-id', true, Date.now());
    await expect(
      relay(
        'update_skill',
        {
          skillId: 'no-agent-id',
          name: 'no-agent-id',
          description: 'no-agent-id procedure',
          files: [
            {
              path: 'SKILL.md',
              content: '---\nname: no-agent-id\ndescription: no-agent-id procedure\n---\n\nNew.\n',
            },
          ],
        },
        { chiefAgentId: null },
      ),
    ).rejects.toThrow('locked by the user');
  });
});
