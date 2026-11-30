import type { NativeTrayMenu } from '@cairn/shared/desktop-shell';
import { expect, test } from 'vitest';
import { resolvedDesktopLocale } from '../src/locale.js';
import { nativeMenuWithHostState } from '../src/native-tray.js';
import { trayMenuTemplate } from '../src/tray-menu.js';

const hostState = { keepAwake: 'system' as const, lidClosedAvailable: true, runner: 'on' as const };

const copy = {
  zh: {
    heading: '有任务运行时保持唤醒',
    screenOn: '屏幕常亮',
    system: '屏幕可熄灭',
    lidClosed: '合盖继续运行',
  },
  en: {
    heading: 'Stay awake while tasks run',
    screenOn: 'Keep the screen on',
    system: 'Let the screen sleep',
    lidClosed: 'Keep running with the lid closed',
  },
} as const;

function pageMenu(locale: 'zh' | 'en'): NativeTrayMenu {
  const words = copy[locale];
  return {
    label: 'Cairn',
    items: [
      {
        kind: 'row',
        id: 'coordinator',
        title: 'Coordinator',
        open: { kind: 'path', path: '/app' },
      },
      { kind: 'switch', id: 'runner', title: 'Runner', on: true, enabled: true },
      { kind: 'header', id: 'keep-awake-title', title: words.heading },
      {
        kind: 'choice',
        id: 'keep-awake-screen-on',
        title: words.screenOn,
        on: false,
        enabled: true,
      },
      { kind: 'choice', id: 'keep-awake-system', title: words.system, on: true, enabled: true },
      {
        kind: 'choice',
        id: 'keep-awake-lid-closed',
        title: words.lidClosed,
        on: false,
        enabled: true,
      },
      {
        kind: 'command',
        id: 'quit',
        title: locale === 'zh' ? '退出 Cairn' : 'Quit Cairn',
        key: 'q',
      },
    ],
  };
}

function tileOf(menu: NativeTrayMenu) {
  const tile = menu.items.find((item) => item.kind === 'disclosure');
  if (tile?.kind !== 'disclosure') throw new Error('the menu has no keep-awake disclosure');
  return tile;
}

test('the rebuilt keep-awake tile follows the app language, not the OS language', () => {
  expect(resolvedDesktopLocale('zh', 'en-US')).toBe('zh');
  expect(resolvedDesktopLocale('en', 'zh-Hans-CN')).toBe('en');
  expect(resolvedDesktopLocale(null, 'zh-Hans-CN')).toBe('zh');
  expect(resolvedDesktopLocale(null, 'en-US')).toBe('en');

  const menu = nativeMenuWithHostState(
    pageMenu('zh'),
    resolvedDesktopLocale('zh', 'en-US'),
    hostState,
  );
  expect(tileOf(menu).title).toBe('保持唤醒');
  expect(tileOf(menu).help).toBe('有任务运行时保持唤醒');
  const rendered = JSON.stringify(menu);
  for (const english of [
    'Stay awake',
    'Keep the screen on',
    'Let the screen sleep',
    'Keep running with the lid closed',
    'Quit Cairn',
  ]) {
    expect(rendered).not.toContain(english);
  }
});

test('the skeleton and the Electron fallback menu use the same resolved locale', () => {
  const skeleton = nativeMenuWithHostState(null, resolvedDesktopLocale('zh', 'en-US'), hostState);
  expect(tileOf(skeleton).title).toBe('保持唤醒');
  const rendered = JSON.stringify(skeleton);
  for (const english of ['Stay awake', 'Open Cairn', 'Quit Cairn']) {
    expect(rendered).not.toContain(english);
  }

  const template = trayMenuTemplate(
    null,
    'system',
    true,
    { open: () => {}, setKeepAwake: () => {}, quit: () => {} },
    resolvedDesktopLocale('zh', 'en-US'),
  );
  const labels = template.map((item) => item.label ?? '');
  expect(labels).toContain('有任务运行时保持唤醒');
  expect(labels).toContain('屏幕常亮');
  for (const english of ['Stay awake while tasks run', 'Keep the screen on']) {
    expect(labels).not.toContain(english);
  }
});

test('a language change rebuilds every tray title, with nothing left in the old language', () => {
  const zh = nativeMenuWithHostState(
    pageMenu('zh'),
    resolvedDesktopLocale('zh', 'en-US'),
    hostState,
  );
  const en = nativeMenuWithHostState(
    pageMenu('en'),
    resolvedDesktopLocale('en', 'en-US'),
    hostState,
  );
  expect(tileOf(zh).title).toBe('保持唤醒');
  expect(tileOf(en).title).toBe('Stay awake');
  expect(tileOf(en).children.map((item) => item.title)).toEqual([
    'Keep the screen on',
    'Let the screen sleep',
    'Keep running with the lid closed',
  ]);
  expect(tileOf(zh).children.map((item) => item.title)).toEqual([
    '屏幕常亮',
    '屏幕可熄灭',
    '合盖继续运行',
  ]);
});
