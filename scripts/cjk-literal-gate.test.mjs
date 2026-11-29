import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  compareToBaseline,
  lineViolations,
  normalizeLine,
  readBaseline,
  scanTree,
} from './cjk-literal-gate.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const gate = resolve('scripts/cjk-literal-gate.mjs');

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

test('flags a new literal and accepts baseline lines', () => {
  const root = makeTestTempDir('cjk-gate-');
  try {
    mkdirSync(join(root, 'apps/server/src'), { recursive: true });
    writeFileSync(join(root, 'apps/server/src/notice.ts'), "export const a = '已知中文';\n");
    const baseline = {
      'apps/server/src/notice.ts': [normalizeLine("export const a = '已知中文';")],
    };
    assert.deepEqual(compareToBaseline(scanTree(root), baseline), { added: [], stale: [] });

    writeFileSync(
      join(root, 'apps/server/src/notice.ts'),
      "export const a = '已知中文';\nexport const b = '新增中文';\n",
    );
    const added = compareToBaseline(scanTree(root), baseline).added;
    assert.deepEqual(added, [
      { path: 'apps/server/src/notice.ts', line: "export const b = '新增中文';" },
    ]);
  } finally {
    releaseTestTempDir(root);
  }
});

test('stale baseline entries fail the gate', () => {
  const baseline = {
    'apps/server/src/gone.ts': ["export const gone = '旧中文';"],
  };
  const { added, stale } = compareToBaseline({}, baseline);
  assert.deepEqual(added, []);
  assert.deepEqual(stale, [
    { path: 'apps/server/src/gone.ts', line: "export const gone = '旧中文';" },
  ]);
});

test('real parent notification literals are red against the baseline', () => {
  const baseline = readBaseline();
  const parentRouter = [
    `  todo_done: (title) => \`任务「\${title}」已完成\`,`,
    `  watchdog_flag: (title) => \`任务「\${title}」需要你处理\`,`,
    "  const title = (taskTitle ?? record.entityRef.title) || record.agent.name || '任务';",
  ].map(normalizeLine);
  const current = { 'apps/server/src/services/notification-router.ts': parentRouter };
  const { added } = compareToBaseline(current, baseline);
  assert.equal(added.length, 3);
});

test('the current tree matches the committed baseline', () => {
  const result = spawnSync('node', [gate], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /0 new, 0 stale/);
});
