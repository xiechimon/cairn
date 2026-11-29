import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { project } from '../src/db/schema.js';
import { runGit } from '../src/lib/git.js';
import { bootServer, req } from './helpers.js';

const s = bootServer();
const tempDirs: string[] = [];
const originalPath = process.env.PATH;
const originalFakeGitLog = process.env.FAKE_GIT_LOG;
const originalFakeGitDelay = process.env.FAKE_GIT_DELAY_MS;
const originalFakeGitFailCommand = process.env.FAKE_GIT_FAIL_COMMAND;

afterAll(() => {
  s.dispose();
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  for (const [key, value] of [
    ['FAKE_GIT_LOG', originalFakeGitLog],
    ['FAKE_GIT_DELAY_MS', originalFakeGitDelay],
    ['FAKE_GIT_FAIL_COMMAND', originalFakeGitFailCommand],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

interface GitEvent {
  event: 'start' | 'end';
  command: string;
  at: number;
}

function installFakeGit(delayMs: number, failCommand: string | null = null) {
  const dir = makeTestTempDir('hosted-fake-git-');
  tempDirs.push(dir);
  const logPath = join(dir, 'events.jsonl');
  const executable = join(dir, 'git');
  const runner = join(dir, 'git-runner.cjs');
  writeFileSync(
    runner,
    `const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const log = process.env.FAKE_GIT_LOG;
const record = (event) => appendFileSync(log, JSON.stringify({ event, command: args[0], at: Date.now() }) + '\\n');
record('start');
setTimeout(() => {
  if (args[0] === process.env.FAKE_GIT_FAIL_COMMAND) process.exit(2);
  if (args[0] === '--version') process.stdout.write('fake-git\\n');
  if (args[0] === 'fast-import') process.stdout.write('a'.repeat(40) + '\\n');
  record('end');
}, Number(process.env.FAKE_GIT_DELAY_MS));
`,
  );
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runner)} "$@"\n`,
  );
  chmodSync(executable, 0o755);
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  process.env.FAKE_GIT_LOG = logPath;
  process.env.FAKE_GIT_DELAY_MS = String(delayMs);
  process.env.FAKE_GIT_FAIL_COMMAND = failCommand ?? '';
  return {
    logPath,
    events(): GitEvent[] {
      return readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as GitEvent);
    },
  };
}

function maxActiveGit(events: GitEvent[]): number {
  let active = 0;
  let maximum = 0;
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    active += event.event === 'start' ? 1 : -1;
    maximum = Math.max(maximum, active);
  }
  return maximum;
}

async function createHosted(name: string) {
  return req(s.app, 'POST', '/api/projects', { name, repoKind: 'hosted' });
}

describe('hosted repository provisioning', () => {
  test('finishes hosted provisioning within the client deadline with two git processes', async () => {
    const fake = installFakeGit(500);
    const probe = await runGit(['--version']);
    expect(probe.stdout.toString()).toContain('fake-git');
    const started = performance.now();
    const response = await createHosted('delayed-hosted-create');
    const elapsedMs = performance.now() - started;
    expect(response.status).toBe(201);
    const events = fake.events();
    const commands = events
      .filter((event) => event.event === 'start' && event.command !== '--version')
      .map((event) => event.command);

    expect.soft(elapsedMs).toBeLessThan(1_400);
    expect.soft(commands).toEqual(['init', 'fast-import']);
    expect.soft(maxActiveGit(events)).toBe(1);
  });

  test('keeps the bare repository contract with real git', async () => {
    const response = await createHosted('contract-hosted-create');
    const body = await response.text();
    expect(response.status, body).toBe(201);
    const record = JSON.parse(body) as { repoName: string };
    const dir = join(s.reposDir, s.team.id, `${record.repoName}.git`);
    const head = await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: dir });
    expect(head.code).toBe(0);
    expect(head.stdout.toString().trim()).toBe('main');

    for (const [key, value] of [
      ['http.receivepack', 'true'],
      ['http.uploadpack', 'true'],
      ['transfer.hideRefs', 'refs/replace'],
    ] as const) {
      const configured = await runGit(['config', '--get-all', key], { cwd: dir });
      expect(configured.code).toBe(0);
      expect(configured.stdout.toString().trim()).toBe(value);
    }

    const tree = await runGit(['rev-parse', 'refs/heads/main^{tree}'], { cwd: dir });
    expect(tree.code).toBe(0);
    expect(tree.stdout.toString().trim()).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });

  test('removes the partial repository and inserts no project when git setup fails', async () => {
    installFakeGit(20, 'fast-import');
    const response = await createHosted('failed-hosted-create');
    expect(response.status).toBe(500);
    expect(
      s.db.select().from(project).where(eq(project.name, 'failed-hosted-create')).get(),
    ).toBeUndefined();
    expect(existsSync(join(s.reposDir, s.team.id, 'failed-hosted-create.git'))).toBe(false);
  });
});
