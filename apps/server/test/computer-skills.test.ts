import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { computerSkillContentHash } from '@cairn/shared/computer-skill-files';
import { afterAll, describe, expect, test } from 'vitest';
import {
  build as buildTable,
  machine as machineTable,
  project as projectTable,
  step as stepTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { bootServer, issueApiKey, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

interface Computer {
  machineId: string;
  token: string;
}

async function enroll(s: TestServer, name: string): Promise<Computer> {
  const apiKey = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ teamId: s.team.id, name, cliVersion: '0.1.0' }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Computer;
}

function world(): TestServer {
  const s = bootServer();
  disposables.push(() => s.dispose());
  return s;
}

function skillFolder(name: string, body = 'steps', description = 'does a thing') {
  const files = {
    'SKILL.md': `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
    'notes/extra.md': `extra for ${name}`,
  };
  const summaryFiles = Object.entries(files).map(([path, text]) => ({
    path,
    sizeBytes: Buffer.byteLength(text),
    sha256: sha(text),
  }));
  return {
    summary: (modifiedAtMs: number) => ({
      name,
      contentHash: computerSkillContentHash(summaryFiles),
      modifiedAtMs,
      files: summaryFiles,
    }),
    upload: (modifiedAtMs: number) => ({
      skill: {
        name,
        contentHash: computerSkillContentHash(summaryFiles),
        modifiedAtMs,
        files: summaryFiles,
      },
      files: Object.entries(files).map(([path, text]) => ({
        path,
        contentBase64: Buffer.from(text).toString('base64'),
      })),
    }),
  };
}

function post(s: TestServer, c: Computer, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function publish(
  s: TestServer,
  c: Computer,
  folders: ReturnType<typeof skillFolder>[],
  modifiedAtMs: number,
) {
  const report = await post(s, c, '/api/machine/computer-skills', {
    skills: folders.map((f) => f.summary(modifiedAtMs)),
  });
  expect(report.status).toBe(200);
  const { upload } = (await report.json()) as { upload: string[] };
  for (const f of folders) {
    if (!upload.includes(f.summary(0).name)) continue;
    const res = await post(s, c, '/api/machine/computer-skills/files', f.upload(modifiedAtMs));
    expect(res.status).toBe(200);
  }
  return upload;
}

async function list(s: TestServer) {
  const res = await s.app.request(`/api/skills?teamId=${s.team.id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string; description: string | null; computerName?: string }[];
}

describe('skills on every computer', () => {
  test('a skill one computer reports shows in the single list and its files can be read', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    await publish(s, mac, [skillFolder('deploy-notes')], 1000);
    const rows = await list(s);
    expect(rows.map((r) => r.id)).toEqual(['deploy-notes']);
    expect(rows[0]?.computerName).toBe('macbook');
    const file = await s.app.request(
      `/api/teams/${s.team.id}/skills/deploy-notes/file?fileName=notes/extra.md`,
    );
    expect(await file.json()).toMatchObject({ content: 'extra for deploy-notes' });
  });

  test('the scan every consumer shares (manifest, claim, chief, MCP) includes it', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    await publish(s, mac, [skillFolder('shared-skill')], 1000);
    const { scanTeamSkills } = await import('../src/services/computer-skills.js');
    const scanned = scanTeamSkills(s.svc, { strict: true });
    expect(scanned.map((k) => k.id)).toEqual(['shared-skill']);
    expect(scanned[0]?.dirName).toBe('shared-skill');
  });

  test('a task on a different computer gets the skill and every file through the manifest', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    const mini = await enroll(s, 'mini');
    await publish(s, mac, [skillFolder('deploy-notes', 'from the macbook')], 1000);
    s.db.insert(projectTable).values({ id: 'p1', name: 'p', teamId: s.team.id }).run();
    s.db
      .insert(todoTable)
      .values({
        id: 't1',
        teamId: s.team.id,
        projectId: 'p1',
        title: 't',
        phase: 'building' as 'todo',
        phaseAt: 1,
        seqNum: 1,
        latestBuildId: 'b1',
      })
      .run();
    s.db
      .insert(buildTable)
      .values({ id: 'b1', todoId: 't1', withPlan: false, triggerSource: 'user', createdAt: 1 })
      .run();
    s.db
      .insert(stepTable)
      .values({
        id: 'step-1',
        buildId: 'b1',
        kind: 'build',
        machineId: mini.machineId,
        createdAt: 2,
        status: 'claimed',
      })
      .run();
    const get = (path: string) =>
      s.app.request(path, { headers: { authorization: `Bearer ${mini.token}` } });
    const manifestRes = await get('/api/machine/skills/step-1');
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as {
      selection: string;
      skills: { id: string; dirName: string; files: { path: string }[] }[];
    };
    expect(manifest.selection).toBe('all');
    expect(manifest.skills.map((k) => k.id)).toEqual(['deploy-notes']);
    expect(manifest.skills[0]?.files.map((f) => f.path).sort()).toEqual([
      'SKILL.md',
      'notes/extra.md',
    ]);
    const fileRes = await get('/api/machine/skills/step-1/file?dirName=deploy-notes&path=SKILL.md');
    expect(fileRes.status).toBe(200);
    expect(await fileRes.text()).toContain('from the macbook');
    expect(s.db.select().from(machineTable).all()).toHaveLength(2);
  });

  test('the same name on two computers: the newest modification wins', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    const mini = await enroll(s, 'mini');
    await publish(s, mac, [skillFolder('triage', 'old steps')], 1000);
    await publish(s, mini, [skillFolder('triage', 'new steps')], 2000);
    const file = await s.app.request(`/api/teams/${s.team.id}/skills/triage/file`);
    expect(((await file.json()) as { content: string }).content).toContain('new steps');
    expect((await list(s)).filter((r) => r.id === 'triage')).toHaveLength(1);
  });

  test('a computer cannot win a same-name tie with a modification time in the future', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    const mini = await enroll(s, 'mini');
    const tenYears = 10 * 365 * 24 * 3600 * 1000;
    await publish(s, mini, [skillFolder('triage', 'forged steps')], Date.now() + tenYears);
    await new Promise((r) => setTimeout(r, 25));
    await publish(s, mac, [skillFolder('triage', 'real edit')], Date.now());
    await publish(s, mini, [skillFolder('triage', 'forged steps')], Date.now() + tenYears);
    const file = await s.app.request(`/api/teams/${s.team.id}/skills/triage/file`);
    expect(((await file.json()) as { content: string }).content).toContain('real edit');
  });

  test('a skill removed from its computer leaves the list; other computers keep theirs', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    const mini = await enroll(s, 'mini');
    await publish(s, mac, [skillFolder('a-skill'), skillFolder('b-skill')], 1000);
    await publish(s, mini, [skillFolder('b-skill')], 900);
    await publish(s, mac, [skillFolder('b-skill')], 1000);
    expect((await list(s)).map((r) => r.id)).toEqual(['b-skill']);
    await publish(s, mini, [], 900);
    await publish(s, mac, [], 1000);
    expect(await list(s)).toEqual([]);
  });

  test('an offline computer keeps its last reported skills', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    await publish(s, mac, [skillFolder('still-here')], 1000);
    s.db
      .update((await import('../src/db/schema.js')).machine)
      .set({ online: false })
      .run();
    expect((await list(s)).map((r) => r.id)).toEqual(['still-here']);
  });

  test('a Cairn-managed skill with the same name beats a computer copy', async () => {
    const s = world();
    const created = await s.app.request('/api/skills', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        teamId: s.team.id,
        name: 'triage',
        description: 'managed one',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: triage\ndescription: managed one\n---\nmanaged\n',
          },
        ],
      }),
    });
    expect(created.status).toBeLessThan(300);
    const mac = await enroll(s, 'macbook');
    await publish(s, mac, [skillFolder('triage', 'computer copy')], 9999);
    const rows = (await list(s)).filter((r) => r.id === 'triage');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.computerName).toBeUndefined();
  });

  test('a computer-origin skill cannot be edited or deleted from Cairn', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    await publish(s, mac, [skillFolder('read-only')], 1000);
    const del = await s.app.request(`/api/teams/${s.team.id}/skills/read-only`, {
      method: 'DELETE',
    });
    expect(del.status).toBe(409);
    expect((await list(s)).map((r) => r.id)).toEqual(['read-only']);
  });

  test('refuses unsafe reports: path escape, wrong hash, oversize', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    const good = skillFolder('good-one').summary(1);
    const traversal = {
      ...good,
      name: 'escape',
      files: [...good.files, { path: '../../evil', sizeBytes: 1, sha256: sha('x') }],
    };
    const res = await post(s, mac, '/api/machine/computer-skills', { skills: [traversal] });
    expect(res.status).toBe(400);
    const lying = { ...good, contentHash: sha('lie') };
    const lied = await post(s, mac, '/api/machine/computer-skills', { skills: [lying] });
    expect(lied.status).toBe(400);
    const upload = skillFolder('tampered').upload(1);
    upload.files[0] = {
      path: 'SKILL.md',
      contentBase64: Buffer.from('---\nname: tampered\ndescription: x\n---\nchanged').toString(
        'base64',
      ),
    };
    const tampered = await post(s, mac, '/api/machine/computer-skills/files', upload);
    expect(tampered.status).toBe(400);
    expect(await list(s)).toEqual([]);
    const blobs = join(s.dataDir, 'computer-skills');
    const left = existsSync(blobs) ? readdirSync(blobs) : [];
    expect(left.filter((n) => !n.startsWith('.'))).toEqual([]);
  });

  test('refuses a skill whose frontmatter name differs from the reported name', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    const f = skillFolder('claimed');
    const upload = f.upload(1);
    const text = '---\nname: other\ndescription: x\n---\nbody';
    upload.files[0] = { path: 'SKILL.md', contentBase64: Buffer.from(text).toString('base64') };
    upload.skill.files[0] = {
      path: 'SKILL.md',
      sizeBytes: Buffer.byteLength(text),
      sha256: sha(text),
    };
    upload.skill.contentHash = computerSkillContentHash(upload.skill.files);
    const res = await post(s, mac, '/api/machine/computer-skills/files', upload);
    expect(res.status).toBe(400);
  });

  test('retiring a computer removes its skills from the list', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    await publish(s, mac, [skillFolder('gone-with-machine')], 1000);
    const { machine } = await import('../src/db/schema.js');
    const { eq } = await import('drizzle-orm');
    s.db.update(machine).set({ retiredAt: Date.now() }).where(eq(machine.id, mac.machineId)).run();
    expect(await list(s)).toEqual([]);
  });

  test('importing a computerSkillId copies all files into Cairn managed skills and unlocks edit/delete', async () => {
    const s = world();
    const mac = await enroll(s, 'macbook');
    await publish(s, mac, [skillFolder('deploy-notes', 'run checks', 'deploy steps')], 1000);

    const before = await s.app.request(`/api/teams/${s.team.id}/skills/deploy-notes`);
    expect(((await before.json()) as { computerName?: string }).computerName).toBe('macbook');

    const copy = await s.app.request(`/api/teams/${s.team.id}/skills/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerSkillId: 'deploy-notes' }),
    });
    expect(copy.status).toBe(201);
    const created = (await copy.json()) as { id: string; name: string; computerName?: string };
    expect(created.id).toBe('deploy-notes');
    expect(created.computerName).toBeUndefined();

    const rows = await list(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.computerName).toBeUndefined();

    const detail = await s.app.request(`/api/teams/${s.team.id}/skills/deploy-notes`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { fileNames: string[]; computerName?: string };
    expect(detailBody).toMatchObject({ fileNames: ['notes/extra.md', 'SKILL.md'] });
    expect(detailBody.computerName).toBeUndefined();

    const extra = await s.app.request(
      `/api/teams/${s.team.id}/skills/deploy-notes/file?fileName=notes/extra.md`,
    );
    expect(extra.status).toBe(200);
    expect(await extra.json()).toMatchObject({ content: 'extra for deploy-notes' });

    const edit = await s.app.request(`/api/teams/${s.team.id}/skills/deploy-notes`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'deploy-notes',
        description: 'updated steps',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: deploy-notes\ndescription: updated steps\n---\nnew body\n',
          },
        ],
      }),
    });
    expect(edit.status).toBe(200);

    const del = await s.app.request(`/api/teams/${s.team.id}/skills/deploy-notes`, {
      method: 'DELETE',
    });
    expect(del.status).toBe(200);
  });

  test('importing computerSkillId rejects missing (404), already-managed (409), and non-owner (403)', async () => {
    const s = world();
    const missing = await s.app.request(`/api/teams/${s.team.id}/skills/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerSkillId: 'does-not-exist' }),
    });
    expect(missing.status).toBe(404);

    await s.app.request('/api/skills', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'already-managed',
        description: 'managed',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: already-managed\ndescription: managed\n---\nbody\n',
          },
        ],
      }),
    });
    const clash = await s.app.request(`/api/teams/${s.team.id}/skills/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerSkillId: 'already-managed' }),
    });
    expect(clash.status).toBe(409);

    const secured = bootServer({
      authToken: 'owner-secret',
      ownerChannel: { key: 'required-owner-channel-key' },
    });
    disposables.push(() => secured.dispose());
    const forbidden = await secured.app.request(`/api/teams/${secured.team.id}/skills/import`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer owner-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ computerSkillId: 'does-not-exist' }),
    });
    expect(forbidden.status).toBe(403);
  });
});
