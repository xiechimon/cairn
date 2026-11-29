import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { lineViolations, loadAllowlist, scanTree } from './cjk-literal-gate.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const repo = resolve(import.meta.dirname, '..');

test('flags Chinese literals outside comments and accepts English lines', () => {
  const code = [
    "const title = '任务完成';",
    '// 中文注释不进入用户视线',
    '/* 块注释',
    '   仍是注释 */',
    "const url = 'https://example.com/中文';",
    "const label = 'a // 中文';",
    "const doubled = '中文 // 后面还有字';",
    'const english = 1;',
  ].join('\n');
  assert.deepEqual(lineViolations(code), [1, 5, 6, 7]);
});

test('allowlisted prompt files and locale tables are skipped', () => {
  const root = makeTestTempDir('cjk-gate-');
  try {
    mkdirSync(join(root, 'apps/server/src'), { recursive: true });
    mkdirSync(join(root, 'packages/shared/src/i18n/ui'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(
      join(root, 'scripts/cjk-literal-allowlist.json'),
      JSON.stringify({
        version: 1,
        files: [{ path: 'apps/server/src/prompt.ts', reason: 'agent prompt' }],
      }),
    );
    writeFileSync(join(root, 'apps/server/src/prompt.ts'), "export const a = '提示词';\n");
    writeFileSync(
      join(root, 'packages/shared/src/i18n/ui/shared.ts'),
      "export const x = { zh: '中文', en: 'English' };\n",
    );
    writeFileSync(join(root, 'apps/server/src/notice.ts'), "export const a = '用户文案';\n");
    const allowed = loadAllowlist(join(root, 'scripts/cjk-literal-allowlist.json'));
    const violations = scanTree(root, ['apps/server/src', 'packages/shared/src'], allowed);
    assert.deepEqual(
      violations.map((entry) => entry.path),
      ['apps/server/src/notice.ts'],
    );
  } finally {
    releaseTestTempDir(root);
  }
});

test('a clean tree passes with no literal outside the allowlist', () => {
  const root = makeTestTempDir('cjk-gate-');
  try {
    mkdirSync(join(root, 'apps/server/src'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(
      join(root, 'scripts/cjk-literal-allowlist.json'),
      JSON.stringify({ version: 1, files: [] }),
    );
    writeFileSync(join(root, 'apps/server/src/notice.ts'), "export const a = 'English';\n");
    assert.deepEqual(scanTree(root, ['apps/server/src'], new Set()), []);
  } finally {
    releaseTestTempDir(root);
  }
});

test('the real parent tree is red against the current allowlist', () => {
  const result = spawnSync(
    'node',
    [join(repo, 'scripts/cjk-literal-gate.mjs'), '--ref', '9d58e0272'],
    { cwd: repo, encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /notification-router\.ts/);
});
