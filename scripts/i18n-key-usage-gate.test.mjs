import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkI18nKeyUsage, extractEnKeys, scanTranslationCalls } from './i18n-key-usage-gate.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

function makeFixture(t, files) {
  const root = makeTestTempDir('i18n-key-usage-gate-');
  t.after(() => releaseTestTempDir(root));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return root;
}

test('extractEnKeys parses bare, single-quoted, double-quoted, and escaped keys', () => {
  const en = [
    'export const EN: Record<string, string> = {',
    "  暂无: 'None',",
    "  '暂无读数': 'No reading',",
    '  "已归档（{count}）": "Archived ({count})",',
    "  'a\\u00a0b': 'a b',",
    '};',
  ].join('\n');
  const keys = extractEnKeys(en);
  assert.equal(keys.has('暂无'), true);
  assert.equal(keys.has('暂无读数'), true);
  assert.equal(keys.has('已归档（{count}）'), true);
  assert.equal(keys.has('a\u00a0b'), true);
});

test('scanTranslationCalls ignores comments and non-t calls while preserving line numbers', () => {
  const src = [
    "// t('注释里的')",
    '/*',
    " * t('多行注释')",
    ' */',
    "const a = obj.t('成员方法');",
    "const b = format('其他函数');",
    "const c = t('暂无');",
    "const d = t('已归档（{count}）', { count: 2 });",
  ].join('\n');
  assert.deepEqual(scanTranslationCalls(src, 'apps/web/src/demo.tsx'), [
    { rel: 'apps/web/src/demo.tsx', line: 7, key: '暂无' },
    { rel: 'apps/web/src/demo.tsx', line: 8, key: '已归档（{count}）' },
  ]);
});

test('fails when a shared EN key is renamed while another caller still uses it', (t) => {
  const root = makeFixture(t, {
    'apps/web/src/i18n/en.ts': [
      'export const EN: Record<string, string> = {',
      "  暂无读数: 'No reading',",
      '};',
    ].join('\n'),
    'apps/web/src/resources/subscription-quota.tsx': "export const x = t('暂无读数');\n",
    'apps/web/src/other-view.tsx': "export const y = () => t('暂无');\n",
  });
  const result = checkI18nKeyUsage(root);
  assert.equal(result.ok, false);
  assert.equal(result.callCount, 2);
  assert.deepEqual(result.violations, [
    { rel: 'apps/web/src/other-view.tsx', line: 1, key: '暂无' },
  ]);
});

test('passes when shared EN key is kept alongside a new specific key', (t) => {
  const root = makeFixture(t, {
    'apps/web/src/i18n/en.ts': [
      'export const EN: Record<string, string> = {',
      "  暂无: 'None',",
      "  暂无读数: 'No reading',",
      '};',
    ].join('\n'),
    'apps/web/src/resources/subscription-quota.tsx': "export const x = t('暂无读数');\n",
    'apps/web/src/other-view.tsx': "export const y = () => t('暂无');\n",
  });
  const result = checkI18nKeyUsage(root);
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('fails closed when en.ts is missing', (t) => {
  const root = makeFixture(t, {
    'apps/web/src/other-view.tsx': "export const y = t('暂无');\n",
  });
  const result = checkI18nKeyUsage(root);
  assert.equal(result.ok, false);
  assert.equal(result.violations[0]?.key, '<missing en.ts>');
});
