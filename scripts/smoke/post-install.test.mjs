import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';
import * as smoke from './post-install.mjs';
import {
  assertServesCommit,
  buildStartTaskSeedPrompt,
  formatExpectedServerVersion,
  overlapsTrafficLights,
  parseArgs,
  seedEveryTable,
  smokableBundle,
} from './post-install.mjs';

const CLI = join(import.meta.dirname, 'post-install.mjs');

test('parseArgs defaults to the local installed app', () => {
  const args = parseArgs([]);
  assert.equal(args.app, null);
  assert.equal(args.base, 'http://127.0.0.1:54400');
  assert.match(args.userData, /Application Support\/@cairn\/desktop$/);
  assert.equal(args.token, null);
  assert.equal(args.evidence, null);
  assert.equal(args.checks, null);
  assert.equal(args.expectCommit, null);
});

test('parseArgs --app skips the user-data default', () => {
  const args = parseArgs(['--app', '/Applications/Cairn.app']);
  assert.equal(args.app, '/Applications/Cairn.app');
  assert.equal(args.userData, null);
});

test('parseArgs reads every flag', () => {
  const args = parseArgs([
    '--base',
    'http://127.0.0.1:9999',
    '--user-data',
    '/tmp/profile',
    '--token',
    'tok123',
    '--evidence',
    '/tmp/evidence',
    '--checks',
    'start-task-echo,settings-titlebar,ime-composition,server-version',
    '--expect-commit',
    'b61ef34',
  ]);
  assert.equal(args.expectCommit, 'b61ef34');
  assert.equal(args.base, 'http://127.0.0.1:9999');
  assert.equal(args.userData, '/tmp/profile');
  assert.equal(args.token, 'tok123');
  assert.equal(args.evidence, '/tmp/evidence');
  assert.deepEqual(args.checks, [
    'start-task-echo',
    'settings-titlebar',
    'ime-composition',
    'server-version',
  ]);
});

test('parseArgs rejects unknown arguments and unknown checks', () => {
  assert.throws(() => parseArgs(['--bogus']), /unknown argument: --bogus/);
  assert.throws(() => parseArgs(['stray']), /unknown argument: stray/);
  assert.throws(() => parseArgs(['--checks', 'nope']), /unknown check: nope/);
  assert.throws(() => parseArgs(['--checks', '']), /--checks requires at least one check id/);
});

test('smokableBundle refuses the installed app', () => {
  assert.throws(() => smokableBundle('/Applications/Cairn.app'), /installed app/);
  const scratch = makeTestTempDir('post-install-smokable-');
  try {
    mkdirSync(join(scratch, 'Cairn.app'));
    assert.equal(
      smokableBundle(join(scratch, 'Cairn.app')),
      realpathSync(join(scratch, 'Cairn.app')),
    );
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('overlapsTrafficLights detects top-left macOS traffic-light collisions', () => {
  assert.equal(overlapsTrafficLights({ x: 16, y: 12, width: 60, height: 24 }), true);
  assert.equal(overlapsTrafficLights({ x: 16, y: 40, width: 60, height: 24 }), false);
  assert.equal(overlapsTrafficLights({ x: 88, y: 12, width: 60, height: 24 }), false);
});

test('formatExpectedServerVersion formats release and dev SHA labels', () => {
  assert.equal(formatExpectedServerVersion('0.1.738', '606d9c2ef', 'en'), '0.1.738 · 606d9c2');
  assert.equal(formatExpectedServerVersion(null, '606d9c2ef', 'en'), 'Dev · 606d9c2');
  assert.equal(formatExpectedServerVersion(null, '606d9c2ef', 'zh'), '开发版 · 606d9c2');
  assert.equal(formatExpectedServerVersion(null, null, 'en'), 'Unknown version');
});

const CANDIDATE = 'b61ef343a4425bb3829c8841a58ecc6078a68238';

test('--expect-commit refuses an app whose server was built from another commit', () => {
  assert.equal(parseArgs(['--expect-commit', CANDIDATE]).expectCommit, CANDIDATE);
  assert.throws(() => parseArgs(['--expect-commit', 'main']), /7 to 40 hex digits/);
  assert.throws(() => parseArgs(['--expect-commit']), /7 to 40 hex digits/);
  assertServesCommit({ version: '0.1.1163', commit: 'b61ef34' }, CANDIDATE);
  assert.throws(
    () => assertServesCommit({ version: '0.1.1161', commit: 'f7cedae' }, CANDIDATE),
    /serves commit f7cedae \(version 0\.1\.1161\), not b61ef343a4425bb3829c8841a58ecc6078a68238: these checks would judge another build/,
  );
  assert.throws(
    () => assertServesCommit({ version: '0.1.2', commit: null }, CANDIDATE),
    /serves commit unknown/,
  );
  assert.throws(
    () => assertServesCommit({ version: null, commit: 'b61' }, CANDIDATE),
    /serves commit b61 /,
  );
});

test('each packaged run names the commit it judges, on a bundle the live smoke never launched', () => {
  const root = join(import.meta.dirname, '..', '..');
  const command = (path, script) => {
    const text = readFileSync(join(root, path), 'utf8').replace(/\\\n\s*/g, ' ');
    const line = text.split('\n').find((entry) => entry.includes(script));
    assert.ok(line, `${path} does not run ${script}`);
    return line;
  };
  const SMOKE = 'scripts/smoke/post-install.mjs';
  const ci = command('scripts/desktop-smoke.sh', SMOKE);
  assert.match(ci, /--expect-commit "\$\(git rev-parse HEAD\)"/);
  assert.match(
    command('.github/workflows/desktop-release-migration.yml', SMOKE),
    /--expect-commit "\$SHA"/,
  );
  const launched = /smoke-mac\.mjs "([^"]+)"/.exec(
    command('scripts/desktop-smoke.sh', 'scripts/smoke-mac.mjs'),
  )[1];
  const judged = /--app "([^"]+)"/.exec(ci)[1];
  assert.notEqual(
    judged,
    launched,
    'the live smoke checks for updates and installs the published release over the bundle it launched',
  );
});

test('buildStartTaskSeedPrompt formats synthetic orchestration payload cleanly', () => {
  const text = buildStartTaskSeedPrompt({ id: 'todo-42', seqNum: 42, spec: 'Check echo' });
  assert.match(text, /^开始任务 #42\n\n编排请求：\[#42\]\(todo:todo-42\)/);
  assert.match(text, /> Check echo$/);
});

test('seedEveryTable seeds a fenced step and each present side group', () => {
  const scratch = makeTestTempDir('post-install-step-');
  const path = join(scratch, 'server.db');
  try {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE step (id TEXT PRIMARY KEY NOT NULL);
      CREATE TRIGGER step_require_writer_generation_insert BEFORE INSERT ON step
      BEGIN SELECT CASE WHEN cairn_step_write_generation() IS NOT 1
        THEN RAISE(ABORT, 'incompatible step writer generation') END; END;
      CREATE TRIGGER step_require_writer_generation_update BEFORE UPDATE ON step
      BEGIN SELECT CASE WHEN cairn_step_write_generation() IS NOT 1
        THEN RAISE(ABORT, 'incompatible step writer generation') END; END;
      CREATE TABLE step_quota (stepId TEXT PRIMARY KEY REFERENCES step(id), quotaBlock TEXT, fallback TEXT, ranModel TEXT);
      CREATE TABLE step_subscription (stepId TEXT PRIMARY KEY REFERENCES step(id), claudeSubscriptionId TEXT, devinSubscriptionId TEXT, antigravitySubscriptionId TEXT);
      CREATE TABLE step_schedule (stepId TEXT PRIMARY KEY REFERENCES step(id), scheduleId TEXT, scheduledBy TEXT);
      CREATE TABLE step_memory_trace (stepId TEXT PRIMARY KEY REFERENCES step(id), memoryTrace TEXT NOT NULL);
      CREATE TABLE step_skill_injection (stepId TEXT PRIMARY KEY REFERENCES step(id), skillInjection TEXT NOT NULL);
      CREATE TABLE step_blocker_handoff (stepId TEXT PRIMARY KEY REFERENCES step(id), blockerHandoff TEXT NOT NULL);
    `);
    db.close();
    const result = seedEveryTable(path, 'fixture');
    smoke.assertStepSamples(path, result.stepSamples);
    assert.equal(result.seeded, 7);
    assert.deepEqual(result.skipped, []);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      for (const [table, column] of [
        ['step_quota', 'quotaBlock'],
        ['step_subscription', 'claudeSubscriptionId'],
        ['step_schedule', 'scheduleId'],
        ['step_memory_trace', 'memoryTrace'],
        ['step_skill_injection', 'skillInjection'],
        ['step_blocker_handoff', 'blockerHandoff'],
      ]) {
        assert.equal(
          check.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} IS NOT NULL`).get().n,
          1,
        );
      }
    } finally {
      check.close();
    }
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('seedEveryTable supports unmarked steps but never skips a failed step insert', () => {
  const scratch = makeTestTempDir('post-install-old-step-');
  try {
    const path = join(scratch, 'server.db');
    const db = new DatabaseSync(path);
    db.exec(
      `CREATE TABLE step (id TEXT PRIMARY KEY NOT NULL, quotaBlock TEXT, fallback TEXT, ranModel TEXT, claudeSubscriptionId TEXT, devinSubscriptionId TEXT, antigravitySubscriptionId TEXT, scheduleId TEXT, scheduledBy TEXT, memoryTrace TEXT, skillInjection TEXT, blockerHandoff TEXT)`,
    );
    db.close();
    assert.equal(seedEveryTable(path, 'old').seeded, 1);
    const blocked = new DatabaseSync(path);
    blocked.exec(
      `CREATE TRIGGER unrelated BEFORE INSERT ON step BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
    );
    blocked.close();
    assert.throws(() => seedEveryTable(path, 'blocked'), /blocked/);
    const unmarked = join(scratch, 'unmarked.db');
    const fenced = new DatabaseSync(unmarked);
    fenced.exec(`CREATE TABLE step (id TEXT PRIMARY KEY NOT NULL, quotaBlock TEXT, fallback TEXT, ranModel TEXT, claudeSubscriptionId TEXT, devinSubscriptionId TEXT, antigravitySubscriptionId TEXT, scheduleId TEXT, scheduledBy TEXT, memoryTrace TEXT, skillInjection TEXT, blockerHandoff TEXT);
      CREATE TRIGGER other_insert BEFORE INSERT ON step
      BEGIN SELECT cairn_step_write_generation(); END;`);
    fenced.close();
    assert.throws(() => seedEveryTable(unmarked, 'unmarked'), /cairn_step_write_generation/);
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('seedOwnerLocale makes the migrated owner Chinese before the packaged app boots', () => {
  const scratch = makeTestTempDir('post-install-locale-');
  try {
    const path = join(scratch, 'server.db');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE user (id TEXT PRIMARY KEY NOT NULL, locale TEXT)');
    db.exec("INSERT INTO user (id, locale) VALUES ('owner', 'en')");
    db.close();
    assert.equal(smoke.seedOwnerLocale(path), 1);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(check.prepare("SELECT locale FROM user WHERE id = 'owner'").get().locale, 'zh');
    } finally {
      check.close();
    }
    const empty = join(scratch, 'empty.db');
    new DatabaseSync(empty).exec('CREATE TABLE user (id TEXT PRIMARY KEY NOT NULL, locale TEXT)');
    assert.throws(() => smoke.seedOwnerLocale(empty), /no owner row/);
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('seedEveryTable gives the schedule table one XOR target instead of skipping it', () => {
  const scratch = makeTestTempDir('post-install-schedule-');
  try {
    const path = join(scratch, 'server.db');
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE step (id TEXT PRIMARY KEY NOT NULL,
        quotaBlock TEXT, fallback TEXT, ranModel TEXT,
        claudeSubscriptionId TEXT, devinSubscriptionId TEXT, antigravitySubscriptionId TEXT,
        scheduleId TEXT, scheduledBy TEXT, memoryTrace TEXT, skillInjection TEXT, blockerHandoff TEXT);
      CREATE TABLE team (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE schedule (
        id TEXT PRIMARY KEY NOT NULL,
        teamId TEXT NOT NULL REFERENCES team(id),
        todoId TEXT,
        chiefThreadId TEXT,
        kind TEXT NOT NULL,
        tz TEXT NOT NULL,
        createdBy TEXT NOT NULL,
        CONSTRAINT schedule_target_xor CHECK (
          (todoId IS NOT NULL AND chiefThreadId IS NULL) OR
          (todoId IS NULL AND chiefThreadId IS NOT NULL)
        )
      );
    `);
    db.close();
    const result = seedEveryTable(path, 'fixture');
    assert.deepEqual(result.skipped, []);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      const row = check.prepare('SELECT todoId, chiefThreadId FROM schedule').get();
      assert.equal(row.todoId, 'smoke-schedule-todo');
      assert.equal(row.chiefThreadId, null);
    } finally {
      check.close();
    }
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('--help prints usage and exits without touching an app', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: node scripts\/smoke\/post-install\.mjs/);
  assert.match(result.stdout, /--app/);
  assert.match(result.stdout, /--checks/);
});

test('legacy step samples survive migration exactly, including absent groups', () => {
  const scratch = makeTestTempDir('post-install-legacy-');
  const path = join(scratch, 'server.db');
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE agent_memory (layer TEXT);
      CREATE TABLE step (id TEXT PRIMARY KEY NOT NULL,
      quotaBlock TEXT, fallback TEXT, ranModel TEXT,
      claudeSubscriptionId TEXT, devinSubscriptionId TEXT, antigravitySubscriptionId TEXT,
      scheduleId TEXT, scheduledBy TEXT, memoryTrace TEXT, skillInjection TEXT, blockerHandoff TEXT)`);
    db.close();
    const seeded = seedEveryTable(path, 'legacy');
    const before = new DatabaseSync(path, { readOnly: true });
    assert.equal(
      before.prepare('SELECT quotaBlock FROM step WHERE id = ?').get('legacy-step').quotaBlock,
      smoke.STEP_GROUP_SAMPLES.step_quota.quotaBlock,
    );
    before.close();
    const upgraded = new DatabaseSync(path);
    upgraded.exec(
      readFileSync(
        new URL('../../apps/server/drizzle/0272_step_side_tables.sql', import.meta.url),
        'utf8',
      ),
    );
    upgraded.close();
    smoke.assertStepSamples(path, seeded.stepSamples);
    const changed = new DatabaseSync(path);
    changed.exec("UPDATE step_quota SET fallback = 'altered'");
    changed.close();
    assert.throws(() => smoke.assertStepSamples(path, seeded.stepSamples));
    const missing = new DatabaseSync(path);
    missing.exec(
      'DELETE FROM step_quota; DELETE FROM step_subscription; DELETE FROM step_schedule; DELETE FROM step_memory_trace; DELETE FROM step_skill_injection; DELETE FROM step_blocker_handoff',
    );
    missing.close();
    assert.throws(() => smoke.assertStepSamples(path, seeded.stepSamples));
    const dropped = new DatabaseSync(path);
    dropped.exec('DROP TABLE step_schedule');
    dropped.close();
    assert.throws(() => smoke.assertStepSamples(path, seeded.stepSamples));
    const incompletePath = join(scratch, 'incomplete.db');
    const incomplete = new DatabaseSync(incompletePath);
    incomplete.exec('CREATE TABLE step (id TEXT PRIMARY KEY NOT NULL)');
    incomplete.close();
    assert.throws(
      () => seedEveryTable(incompletePath, 'incomplete'),
      /required smoke column step\.quotaBlock missing/,
    );
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('checkModels opens the routing tab where frequent-models is rendered', async () => {
  let visitedUrl = null;
  const optionLocator = {
    first: () => ({ waitFor: async () => {} }),
    allTextContents: async () => [],
  };
  const makeModelRow = (model) => ({
    waitFor: async () => {},
    getAttribute: async (attr) => (attr === 'data-unavailable' ? null : null),
    textContent: async () => `${model.name} ${model.vendor}`,
    locator: (selector) => {
      if (selector === `svg path[d="${model.iconPath}"]`) {
        return { count: async () => 1 };
      }
      if (selector === '.frequent-model-level') {
        return {
          count: async () => 1,
          first: () => ({
            click: async () => {
              optionLocator.allTextContents = async () => [...model.levels];
            },
          }),
        };
      }
      return { count: async () => 0 };
    },
    page: () => ({
      getByRole: (role) => (role === 'option' ? optionLocator : {}),
      keyboard: { press: async () => {} },
    }),
  });
  const sectionLocator = {
    waitFor: async () => {
      if (
        visitedUrl === null ||
        visitedUrl.pathname !== '/app/settings/routing' ||
        (visitedUrl.searchParams.get('tab') !== 'routing' &&
          visitedUrl.hash !== '#frequent-models' &&
          !visitedUrl.hash.startsWith('#route-'))
      ) {
        throw new Error(
          `frequent-models not rendered for ${visitedUrl?.toString() ?? 'unvisited'}`,
        );
      }
    },
    getByTestId: (id) => {
      if (id !== 'frequent-model-row') return { filter: () => ({ waitFor: async () => {} }) };
      return {
        filter: ({ hasText }) => {
          const model = [smoke.SWE2, smoke.CLAUDE].find((item) => item.name === hasText);
          if (!model) throw new Error(`unexpected model filter: ${hasText}`);
          return makeModelRow(model);
        },
      };
    },
  };
  const page = {
    goto: async (url) => {
      visitedUrl = new URL(url);
    },
    getByRole: (role, opts) => {
      if (role === 'dialog' && opts?.name === '设置') {
        return {
          waitFor: async () => {},
          getByTestId: (id) => (id === 'frequent-models' ? sectionLocator : null),
        };
      }
      throw new Error(`unexpected getByRole(${role}, ${JSON.stringify(opts)})`);
    },
  };
  await smoke.checkModels(page, { base: 'http://127.0.0.1:54400', lang: 'zh' });
  assert.equal(visitedUrl?.pathname, '/app/settings/routing');
  assert.equal(visitedUrl?.searchParams.get('tab'), 'routing');
});

async function withRemoteRoutesServer(routes, fn) {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/remote/routes') {
      assert.equal(req.headers.authorization, 'Bearer smoke-token');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ environmentId: 'env-smoke', routes }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function matchesRemoteSelector(element, selector) {
  return selector
    .split(',')
    .map((part) => part.trim())
    .some((part) => {
      const match = /^\[data-testid="([^"]+)"\](:not\(\[disabled\]\))?$/.exec(part);
      if (!match) return false;
      if (element.testId !== match[1]) return false;
      if (match[2] && element.disabled) return false;
      return true;
    });
}

function makeRemoteSettingsPage(elements) {
  let visitedUrl = null;
  return {
    get visitedUrl() {
      return visitedUrl;
    },
    goto: async (url) => {
      visitedUrl = new URL(url);
    },
    getByRole: (role, opts) => {
      if (role === 'dialog' && opts?.name === '设置') {
        return { waitFor: async () => {} };
      }
      throw new Error(`unexpected getByRole(${role}, ${JSON.stringify(opts)})`);
    },
    locator: (selector) => ({
      first: () => {
        const matched =
          visitedUrl?.pathname === '/app/settings/remote'
            ? elements.find((element) => matchesRemoteSelector(element, selector))
            : undefined;
        return {
          waitFor: async () => {
            if (matched === undefined) {
              throw new Error(`timed out waiting for ${selector}`);
            }
          },
          getAttribute: async (attr) => (attr === 'data-testid' ? (matched?.testId ?? null) : null),
        };
      },
    }),
  };
}

test('checkRemote accepts pair-new-device when routes are empty and default signal is active', async () => {
  await withRemoteRoutesServer([], async (base) => {
    const page = makeRemoteSettingsPage([
      { testId: 'webrtc-remote-section' },
      { testId: 'pair-new-device', disabled: false },
    ]);
    const detail = await smoke.checkRemote(page, { base, token: 'smoke-token', lang: 'zh' });
    assert.equal(page.visitedUrl?.pathname, '/app/settings/remote');
    assert.equal(detail, '0 remote route(s); pairing ready');
  });
});

test('checkRemote waits past disabled pair-new-device and supports blocked/empty/route states', async () => {
  await withRemoteRoutesServer([], async (base) => {
    const loadingOnlyPage = makeRemoteSettingsPage([{ testId: 'pair-new-device', disabled: true }]);
    await assert.rejects(
      () => smoke.checkRemote(loadingOnlyPage, { base, token: 'smoke-token', lang: 'zh' }),
      /timed out waiting for/,
    );

    const blockedPage = makeRemoteSettingsPage([
      { testId: 'pairing-blocked' },
      { testId: 'remote-routes-empty' },
      { testId: 'pair-new-device', disabled: true },
    ]);
    assert.equal(
      await smoke.checkRemote(blockedPage, { base, token: 'smoke-token', lang: 'zh' }),
      '0 remote route(s); pairing blocked',
    );

    const emptyPage = makeRemoteSettingsPage([{ testId: 'remote-routes-empty' }]);
    assert.equal(
      await smoke.checkRemote(emptyPage, { base, token: 'smoke-token', lang: 'zh' }),
      '0 remote route(s); empty',
    );
  });

  await withRemoteRoutesServer([{ url: 'http://192.168.1.10:8787', kind: 'lan' }], async (base) => {
    const routePage = makeRemoteSettingsPage([
      { testId: 'remote-routes-section' },
      { testId: 'pair-new-device', disabled: false },
    ]);
    assert.equal(
      await smoke.checkRemote(routePage, { base, token: 'smoke-token', lang: 'zh' }),
      '1 remote route(s); pairing ready',
    );
  });
});

test('seedEveryTable succeeds cleanly on a post-0310 DB without step tables', () => {
  const scratch = makeTestTempDir('post-install-post0310-');
  const path = join(scratch, 'server.db');
  try {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE team (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
      CREATE TABLE project (id TEXT PRIMARY KEY NOT NULL, teamId TEXT NOT NULL REFERENCES team(id), name TEXT NOT NULL);
    `);
    db.close();
    const result = seedEveryTable(path, 'oar');
    assert.equal(result.seeded, 2);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.stepSamples, null);
  } finally {
    releaseTestTempDir(scratch);
  }
});

test('assertStepSamples passes after 0310_retire_step_tables drops all step tables, and throws on partial drops', () => {
  const scratch = makeTestTempDir('post-install-retire0310-');
  const path = join(scratch, 'server.db');
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE agent_memory (layer TEXT);
      CREATE TABLE step (id TEXT PRIMARY KEY NOT NULL,
        quotaBlock TEXT, fallback TEXT, ranModel TEXT,
        claudeSubscriptionId TEXT, devinSubscriptionId TEXT, antigravitySubscriptionId TEXT,
        scheduleId TEXT, scheduledBy TEXT, memoryTrace TEXT, skillInjection TEXT, blockerHandoff TEXT);`);
    db.close();
    const seeded = seedEveryTable(path, 'retire');
    const upgraded = new DatabaseSync(path);
    upgraded.exec(
      readFileSync(
        new URL('../../apps/server/drizzle/0272_step_side_tables.sql', import.meta.url),
        'utf8',
      ),
    );
    upgraded.close();
    smoke.assertStepSamples(path, seeded.stepSamples);

    const partial = new DatabaseSync(path);
    partial.exec('DROP TABLE step_quota;');
    partial.close();
    assert.throws(
      () => smoke.assertStepSamples(path, seeded.stepSamples),
      /no such table: step_quota/,
    );

    const retired = new DatabaseSync(path);
    retired.exec(
      readFileSync(
        new URL('../../apps/server/drizzle/0310_retire_step_tables.sql', import.meta.url),
        'utf8',
      ),
    );
    retired.close();
    smoke.assertStepSamples(path, seeded.stepSamples);
  } finally {
    releaseTestTempDir(scratch);
  }
});
