import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import type { AutonomousToken } from '../src/lib/github-token.js';
import { prepareRecoveryBranch } from '../src/services/github-recovery.js';

test('recovery publishes one exact revert commit on a named branch and preserves later changes', async () => {
  const dir = makeTestTempDir('server-recovery-');
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(dir, 'file'), 'good\n');
    git('add', 'file');
    git('commit', '-m', 'green');
    writeFileSync(join(dir, 'file'), 'bad\n');
    git('add', 'file');
    git('commit', '-m', 'bad');
    const bad = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'later'), 'keep\n');
    git('add', 'later');
    git('commit', '-m', 'later');
    const base = git('rev-parse', 'HEAD');
    const bot = {
      name: 'cairnwright[bot]',
      email: '347615582+cairnwright[bot]@users.noreply.github.com',
    };
    const branch = await prepareRecoveryBranch({
      url: dir,
      base,
      reverted: bad,
      token: 'token' as AutonomousToken,
      identity: bot,
    });
    expect(branch).toBe(`cairn-recovery/${bad.slice(0, 8)}`);
    expect(git('show', '-s', '--format=%an <%ae>|%cn <%ce>', branch)).toBe(
      `${bot.name} <${bot.email}>|${bot.name} <${bot.email}>`,
    );
    expect(git('for-each-ref', 'refs/cairn')).toBe('');
    expect(git('show', `${branch}:file`)).toBe('good');
    expect(git('show', `${branch}:later`)).toBe('keep');
    expect(git('rev-list', '--count', `${base}..${branch}`)).toBe('1');
    expect(git('show', '-s', '--format=%B', branch)).toContain(`This reverts commit ${bad}`);
    expect(git('rev-parse', 'main')).toBe(base);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
