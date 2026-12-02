import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';

const WATCH = join(import.meta.dirname, 'deploy-watch.sh');

test('deploy-watch defaults CAIRN_DEPLOY_MIN_INTERVAL_SECONDS to 900s (15m)', (t) => {
  const dir = makeTestTempDir('deploy-watch-interval-');
  t.after(() => releaseTestTempDir(dir));
  const state = join(dir, 'state');
  const checkout = join(dir, 'checkout');
  const appRoot = join(dir, 'app');
  const dataDir = join(dir, 'data');
  const bin = join(dir, 'bin');
  mkdirSync(state, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  mkdirSync(appRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(appRoot, 'DEPLOYED_SHA'), `${'0'.repeat(40)}\n`);
  execFileSync('sqlite3', [join(dataDir, 'server.db'), 'create table if not exists t(x int);']);

  const stub = join(bin, 'git');
  writeFileSync(
    stub,
    `#!/bin/sh
case "$*" in
  *"rev-parse origin/main"*) echo "${'1'.repeat(40)}" ;;
  *rev-parse*) echo "${'0'.repeat(40)}" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );

  const runWatch = (ageMs) => {
    writeFileSync(
      join(state, 'deployed.json'),
      JSON.stringify({
        sha: '0'.repeat(40),
        result: 'deployed',
        at: new Date(Date.now() - ageMs).toISOString(),
      }),
    );
    const env = {
      ...process.env,
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      CAIRN_DEPLOY_STATE: state,
      CAIRN_DEPLOY_BUILD_CHECKOUT: checkout,
      CAIRN_DEPLOY_APP_ROOT: appRoot,
      CAIRN_DATA_DIR: dataDir,
      CAIRN_DEPLOY_QUIET_SECONDS: '0',
    };
    delete env.CAIRN_DEPLOY_MIN_INTERVAL_SECONDS;
    return spawnSync('bash', [WATCH], { env, encoding: 'utf8', timeout: 10_000 });
  };

  const within15m = runWatch(800_000);
  assert.equal(within15m.status, 0, within15m.stderr + within15m.stdout);
  assert.match(within15m.stdout, /min-interval \(\d+s < 900s\)/);

  const past15m = runWatch(950_000);
  assert.equal(past15m.status, 0, past15m.stderr + past15m.stdout);
  assert.doesNotMatch(past15m.stdout, /min-interval/);
});
