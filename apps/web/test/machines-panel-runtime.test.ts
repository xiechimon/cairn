import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import type { AgyRuntimeInventory } from '../src/api/oar-runtimes.js';
import { summarizeAgyRuntime, type AgyStatusLine } from '../src/board/machine-runtime-status.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { OarInspectorShellPanel } from '../src/oar/inspector-shell-panel.js';

function inventory(patch: Partial<AgyRuntimeInventory> = {}): AgyRuntimeInventory {
  return {
    installation: { kind: 'ok', value: { kind: 'available', version: '1.5.25' } },
    capabilities: { kind: 'ok', value: {} },
    models: { kind: 'ok', value: [] },
    auth: {
      kind: 'ok',
      value: {
        kind: 'logged_in',
        account: { plan: 'AI Pro', email: '[REDACTED_EMAIL]' },
      },
    },
    quota: {
      kind: 'ok',
      value: {
        kind: 'available',
        rateLimited: false,
        windows: [{ label: 'Gemini Models', usedRatio: 0.25 }],
      },
    },
    update: {
      kind: 'ok',
      value: { kind: 'ok', installed: '1.5.25', latest: '1.5.25', updateAvailable: false },
    },
    ...patch,
  };
}

function lineOf(lines: readonly AgyStatusLine[], key: AgyStatusLine['key']): AgyStatusLine {
  const found = lines.find((line) => line.key === key);
  if (found === undefined) throw new Error(`missing ${key}`);
  return found;
}

describe('AGY runtime status projection', () => {
  test('a healthy snapshot reports the real version, account, quota and installed update', () => {
    const summary = summarizeAgyRuntime(inventory());

    expect(lineOf(summary.lines, 'install').valueKey).toBe('已安装 {version}');
    expect(lineOf(summary.lines, 'install').vars).toEqual({ version: '1.5.25' });
    expect(lineOf(summary.lines, 'auth').vars).toEqual({ account: 'AI Pro' });
    expect(lineOf(summary.lines, 'quota').vars).toEqual({ label: 'Gemini Models', percent: 25 });
    expect(lineOf(summary.lines, 'update').valueKey).toBe('已是最新版 {version}');
    expect(summary.guidanceKey).toBe('安装、登录与升级均在运行机完成；Cairn 只读取状态。');
  });

  test('an uninstalled runtime never invents an account or quota', () => {
    const summary = summarizeAgyRuntime(
      inventory({
        installation: { kind: 'ok', value: { kind: 'not_found' } },
        auth: { kind: 'unsupported', operation: 'authStatus', reason: 'no probe' },
        quota: { kind: 'unsupported', operation: 'accountUsage', reason: 'no probe' },
      }),
    );

    expect(lineOf(summary.lines, 'install').valueKey).toBe('未安装');
    expect(lineOf(summary.lines, 'install').tone).toBe('wait');
    expect(lineOf(summary.lines, 'auth').valueKey).toBe('登录状态未提供');
    expect(lineOf(summary.lines, 'auth').detail).toBe('no probe');
    expect(lineOf(summary.lines, 'quota').valueKey).toBe('配额状态未提供');
    expect(summary.guidanceKey).toBe('请在运行机安装 AGY 后重试；Cairn 不代为安装。');
  });

  test('login guidance wins over an available update', () => {
    const summary = summarizeAgyRuntime(
      inventory({
        auth: { kind: 'ok', value: { kind: 'logged_out', source: 'cli' } },
        quota: { kind: 'ok', value: { kind: 'reauth_required' } },
        update: {
          kind: 'ok',
          value: { kind: 'ok', installed: '1.5.25', latest: '1.6.0', updateAvailable: true },
        },
      }),
    );

    expect(lineOf(summary.lines, 'auth').valueKey).toBe('未登录');
    expect(lineOf(summary.lines, 'quota').valueKey).toBe('需要重新登录');
    expect(lineOf(summary.lines, 'update').vars).toEqual({ version: '1.6.0' });
    expect(summary.guidanceKey).toBe('请在运行机完成 AGY 登录；Cairn 不代为输入账号。');
  });

  test('upgrade guidance appears only after install and login are healthy', () => {
    const summary = summarizeAgyRuntime(
      inventory({
        update: {
          kind: 'ok',
          value: { kind: 'ok', installed: '1.5.25', latest: '1.6.0', updateAvailable: true },
        },
      }),
    );
    expect(summary.guidanceKey).toBe('请在运行机执行 AGY 升级；Cairn 不代为升级。');
  });

  test('rate limiting is shown instead of a stale quota percentage', () => {
    const summary = summarizeAgyRuntime(
      inventory({
        quota: {
          kind: 'ok',
          value: {
            kind: 'available',
            rateLimited: true,
            windows: [{ label: 'Gemini Models', usedRatio: 0.9 }],
          },
        },
      }),
    );
    expect(lineOf(summary.lines, 'quota').valueKey).toBe('限流中');
  });

  test('a missing or malformed snapshot degrades to explicit quiet lines', () => {
    const missing = summarizeAgyRuntime(undefined);
    expect(missing.lines.map((entry) => entry.valueKey)).toEqual([
      '安装状态暂不可用',
      '登录状态暂不可用',
      '配额暂不可用',
      '更新检查暂不可用',
    ]);
    expect(missing.guidanceKey).toBe('运行时状态暂不可用，稍后重试。');

    const malformed = summarizeAgyRuntime(
      inventory({
        installation: { kind: 'ok', value: {} },
        auth: { kind: 'ok', value: {} as never },
        quota: { kind: 'ok', value: {} as never },
        update: { kind: 'ok', value: {} as never },
      }),
    );
    expect(lineOf(malformed.lines, 'install').valueKey).toBe('安装状态不支持');
    expect(lineOf(malformed.lines, 'auth').valueKey).toBe('登录状态未知');
    expect(lineOf(malformed.lines, 'quota').valueKey).toBe('配额暂不可用');
    expect(lineOf(malformed.lines, 'update').valueKey).toBe('更新检查暂不可用');
  });
});

describe('machine-scoped manual terminal surface', () => {
  test('the shell panel keeps one runner per machine and translated chrome', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorShellPanel, {
          runners: [{ id: 'machine-42', label: 'Mac mini' }],
          state: 'closed',
          defaultOpen: true,
          labels: {
            title: '手动终端',
            runnerLabel: '执行机',
            terminalTitle: '手动终端',
            emptyRunners: '暂无可用的终端',
            connecting: '正在连接',
            connected: '已连接',
            closed: '已关闭',
            error: '无法连接手动终端',
          },
        }),
      }),
    );
    expect(html).toContain('data-runner-id="machine-42"');
    expect(html.match(/data-runner-id=/g)).toHaveLength(1);
    expect(html).toContain('手动终端');
    expect(html).toContain('data-testid="oar-shell-terminal-host"');
  });

  test('machines-panel wires the three views, the xterm adapter and the runtime hook', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../src/board/machines-panel.tsx'),
      'utf8',
    );
    for (const needle of [
      "labelKey: '实况桌面'",
      "labelKey: '浏览器视口'",
      "labelKey: '手动终端'",
      '<OarInspectorShellPanel',
      'createMachineShellAdapter(',
      'useAgyRuntimeInventory(',
      'summarizeAgyRuntime(',
      '<BrowserPane hosted',
    ]) {
      expect(source).toContain(needle);
    }
  });
});
