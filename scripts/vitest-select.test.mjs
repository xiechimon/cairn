import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';
import {
  classifyChanges,
  gitChanges,
  mayReadRepo,
  pruneSharedBarrelRelated,
  readsOutsideImports,
  SELECTOR_CONFIG,
  selectTests,
  shouldIncludeRepoReaders,
} from './vitest-select.mjs';

const FIXTURE = resolve(import.meta.dirname, 'fixtures/vitest-select');
const ALIAS_FIXTURE = resolve(import.meta.dirname, 'fixtures/vitest-select-alias');
const modified = (...paths) => paths.map((path) => ({ status: 'M', path }));
const fixtureFile = (name) => join(FIXTURE, name);

async function select(changes, alwaysRun = ['repo-tree.ts'], options = {}) {
  return selectTests({
    root: FIXTURE,
    changes,
    alwaysRun,
    vitestOptions: { include: ['**/*.check.ts'], ...options },
  });
}

test('a changed module selects only the tests whose imports reach it, plus repo readers', async () => {
  const verdict = await select(modified('a.ts'));
  assert.equal(verdict.all, false);
  assert.equal(verdict.total, 3);
  assert.deepEqual(verdict.files, [fixtureFile('a.check.ts'), fixtureFile('tree.check.ts')]);
});

test('a config-defined alias is followed like a relative import', async () => {
  const verdict = await selectTests({
    root: ALIAS_FIXTURE,
    changes: modified('src/aliased.ts'),
    alwaysRun: [],
    vitestOptions: { config: join(ALIAS_FIXTURE, 'vitest.config.ts') },
  });
  assert.deepEqual(verdict.files, [join(ALIAS_FIXTURE, 'src/alias.check.ts')]);
});

test('the selector loads its own config, which carries the web alias', () => {
  const config = readFileSync(SELECTOR_CONFIG, 'utf8');
  assert.match(config, /find: '@'/);
  assert.match(config, /find: \/\^cn\$\//);
  assert.match(config, /new URL\('\.\.\/apps\/web\/src'/);
  assert.equal(SELECTOR_CONFIG, resolve(import.meta.dirname, 'vitest-select.config.ts'));
});

test('a config file among the repo readers does not widen the selection to every test', async () => {
  const verdict = await select(modified('a.ts'), ['repo-tree.ts', 'apps/web/vite.config.ts']);
  assert.equal(verdict.all, false);
  assert.deepEqual(verdict.files, [fixtureFile('a.check.ts'), fixtureFile('tree.check.ts')]);
});

test('a change no import reaches still runs the tests that read the repo', async () => {
  const verdict = await select(modified('docs/notes.md', '.claude/skills/x/SKILL.md'));
  assert.deepEqual(verdict.files, [fixtureFile('tree.check.ts')]);
});

test('several changed modules reach the union of their tests', async () => {
  const verdict = await select(modified('a.ts', 'b.ts'));
  assert.deepEqual(verdict.files, [
    fixtureFile('a.check.ts'),
    fixtureFile('b.check.ts'),
    fixtureFile('tree.check.ts'),
  ]);
});

test('dependency, config, CI and selector changes run every test', () => {
  for (const path of [
    'package.json',
    'apps/web/package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    'apps/server/tsconfig.json',
    'vitest.config.ts',
    'apps/web/vite.config.ts',
    '.github/workflows/ci.yml',
    '.github/actions/failed-only-restore/action.yml',
    'scripts/vitest-select.mjs',
    'scripts/vitest-timed-shard.mjs',
  ]) {
    assert.equal(classifyChanges(modified(path)).all, true, path);
  }
});

test('a deleted module runs every test because its importers are no longer traceable', () => {
  assert.equal(classifyChanges([{ status: 'D', path: 'apps/server/src/old.ts' }]).all, true);
});

test('non-module files product code may read at run time run every test', () => {
  for (const path of [
    'apps/server/drizzle/0042_new.sql',
    'apps/server/drizzle/meta/_journal.json',
    'apps/web/test/fixtures/board.json',
    'packages/shared/src/catalog.yaml',
    'integration/fixtures/repo/file.txt',
    'eval/tasks/one.json',
  ]) {
    assert.equal(classifyChanges(modified(path)).all, true, path);
  }
});

test('documents and images inside the product tree join the import walk for raw and asset imports', () => {
  const verdict = classifyChanges(modified('apps/web/DESIGN.md', 'apps/desktop/assets/icon.png'));
  assert.equal(verdict.all, false);
  assert.deepEqual(verdict.related, ['apps/web/DESIGN.md', 'apps/desktop/assets/icon.png']);
  assert.deepEqual(classifyChanges(modified('docs/design/x.md')).related, []);
});

test('modules, stylesheets and snapshots join the import walk', () => {
  const verdict = classifyChanges(
    modified(
      'apps/web/src/board.tsx',
      'apps/web/src/styles/app.css',
      'apps/server/test/__snapshots__/routes.test.ts.snap',
    ),
  );
  assert.equal(verdict.all, false);
  assert.deepEqual(verdict.related, [
    'apps/web/src/board.tsx',
    'apps/web/src/styles/app.css',
    'apps/server/test/routes.test.ts',
  ]);
});

test('a file that reads or spawns from a repo path counts as a repo reader', () => {
  assert.equal(
    readsOutsideImports("spawnSync('node', [join(import.meta.dirname, 'x.mjs')]);"),
    true,
  );
  assert.equal(readsOutsideImports("readFileSync(join(REPO_ROOT, 'package.json'));"), true);
  assert.equal(readsOutsideImports("readFileSync(join(tmp, 'state.json'));"), false);
  assert.equal(readsOutsideImports('export const a = 1;'), false);
  assert.equal(readsOutsideImports("await readFile(join(import.meta.dirname, 'x.md'));"), true);
  assert.equal(readsOutsideImports("openSync(join(process.cwd(), 'a.bin'), 'r');"), true);
  assert.equal(readsOutsideImports("for (const f of glob(join(REPO_ROOT, '*.md'))) {}"), true);
});

test('test files inside product source can be repo readers; product modules cannot', () => {
  assert.equal(mayReadRepo('packages/shared/src/catalog.test.ts'), true);
  assert.equal(mayReadRepo('apps/server/src/config.ts'), false);
  assert.equal(mayReadRepo('apps/server/test/helpers.ts'), true);
  assert.equal(mayReadRepo('apps/web/node_modules/x/index.js'), false);
});

test('a commit the checkout does not have fails the selection instead of selecting nothing', () => {
  assert.throws(() => gitChanges('0123456789abcdef0123456789abcdef01234567', 'HEAD'), /git diff/);
});

test('shared barrel pruning targets consumers of exported symbols and excludes unrelated barrel consumers', () => {
  const dir = makeTestTempDir('vitest-select-barrel-');
  try {
    mkdirSync(join(dir, 'packages/shared/src'), { recursive: true });
    mkdirSync(join(dir, 'apps/server/src'), { recursive: true });
    mkdirSync(join(dir, 'apps/web/src'), { recursive: true });
    writeFileSync(
      join(dir, 'packages/shared/package.json'),
      JSON.stringify({ exports: { '.': './src/index.ts', './leaf': './src/node/leaf.ts' } }),
    );
    writeFileSync(
      join(dir, 'packages/shared/src/index.ts'),
      "export * from './alpha.js';\nexport * from './alpha-sibling.js';\nexport * from './beta.js';\nexport * from './with-default.js';\n",
    );
    writeFileSync(
      join(dir, 'packages/shared/src/alpha.ts'),
      'export const ALPHA_LIMIT = 150_000;\nexport type AlphaKind = "a";\n',
    );
    writeFileSync(
      join(dir, 'packages/shared/src/alpha-sibling.ts'),
      "import { ALPHA_LIMIT } from './alpha.js';\nexport const TWICE = ALPHA_LIMIT * 2;\n",
    );
    writeFileSync(
      join(dir, 'packages/shared/src/alpha-sibling.test.ts'),
      "import { TWICE } from './alpha-sibling.js';\nexport const x = TWICE;\n",
    );
    writeFileSync(
      join(dir, 'packages/shared/src/beta.ts'),
      'export const BETA_TEXT = "unrelated";\n',
    );
    writeFileSync(
      join(dir, 'packages/shared/src/with-default.ts'),
      'export default function defOnly() { return 1; }\n',
    );
    writeFileSync(
      join(dir, 'apps/server/src/uses-alpha.ts'),
      "import { ALPHA_LIMIT } from '@cairn/shared';\nexport const n = ALPHA_LIMIT;\n",
    );
    writeFileSync(
      join(dir, 'apps/server/src/uses-twice.ts'),
      "import { TWICE } from '@cairn/shared';\nexport const n2 = TWICE;\n",
    );
    writeFileSync(
      join(dir, 'apps/web/src/uses-star.ts'),
      "import * as shared from '@cairn/shared';\nexport const all = shared;\n",
    );
    writeFileSync(
      join(dir, 'apps/web/src/uses-beta.ts'),
      "import { BETA_TEXT } from '@cairn/shared';\nexport const b = BETA_TEXT;\n",
    );

    const pruned = pruneSharedBarrelRelated(dir, ['packages/shared/src/alpha.ts']);
    assert.deepEqual(pruned.sort(), [
      'apps/server/src/uses-alpha.ts',
      'apps/server/src/uses-twice.ts',
      'apps/web/src/uses-star.ts',
      'packages/shared/src/alpha-sibling.test.ts',
    ]);

    assert.deepEqual(pruneSharedBarrelRelated(dir, ['packages/shared/src/with-default.ts']), [
      'packages/shared/src/with-default.ts',
    ]);
    assert.deepEqual(pruneSharedBarrelRelated(dir, ['packages/shared/src/index.ts']), [
      'packages/shared/src/index.ts',
    ]);
  } finally {
    releaseTestTempDir(dir);
  }
});

test('vitest-light selects affected tests with --preflight-direct before deciding whether fish and zsh must be installed, then installs them from the package cache for the runner image', () => {
  const workflow = readFileSync(
    resolve(import.meta.dirname, '../.github/workflows/ci.yml'),
    'utf8',
  );
  const lightSection =
    workflow.split('\n  vitest-light:\n')[1]?.split('\n  vitest-integration:\n')[0] ?? '';
  const selectIndex = lightSection.indexOf('Select the tests this change can reach');
  const installShellIndex = lightSection.indexOf('Install fish and zsh for the login shell tests');
  assert.ok(selectIndex > 0 && installShellIndex > selectIndex);
  assert.match(lightSection, /CAIRN_VITEST_SELECTION/);
  assert.match(lightSection, /--preflight-direct/);
  assert.match(lightSection, /skipping fish\/zsh install/);
  assert.match(lightSection, /key=fish-zsh-debs-\$\{ImageOS/);
  assert.match(lightSection, /node scripts\/ops\/verify-debs\.mjs "\$debs"/);
  assert.doesNotMatch(lightSection, /sudo dpkg -i/);
  assert.doesNotMatch(lightSection, /ci-retry\.sh sudo apt-get install[^\n]*fish/);
});

test('shouldIncludeRepoReaders defers blanket repo-reading tests on preflight product-code changes only', () => {
  assert.equal(
    shouldIncludeRepoReaders(modified('apps/server/src/coordinator/cache.ts'), {
      preflightDirect: false,
      relatedCount: 1,
    }),
    true,
  );
  assert.equal(
    shouldIncludeRepoReaders(
      modified('apps/server/src/coordinator/cache.ts', 'docs/design/cache.md'),
      {
        preflightDirect: true,
        relatedCount: 1,
      },
    ),
    false,
  );
  assert.equal(
    shouldIncludeRepoReaders(modified('scripts/vitest-select.mjs'), {
      preflightDirect: true,
      relatedCount: 1,
    }),
    true,
  );
  assert.equal(
    shouldIncludeRepoReaders(modified('docs/notes.md'), {
      preflightDirect: true,
      relatedCount: 0,
    }),
    true,
  );
});
