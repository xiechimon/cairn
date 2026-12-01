import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { attentionTitle, routeTitleLabel } from '../src/board/attention-title.js';
import { channelIdentityLabel, setSidebarRailed, useSidebarRailed } from '../src/board/sidebar-state.js';
import { resolveTargetProjectId, tasksAddProjectPickerVisible } from '../src/board/tasks-add-model.js';

const IDENTITY_DICT: Record<string, string> = {
  设置: 'Settings',
  用量: 'Usage',
  新建项目: 'New project',
  项目设置: 'Project settings',
};

const enT = (key: string) => IDENTITY_DICT[key] ?? key;

describe('UI-11 collapsed/mobile channel identity, task-add project picker, and route titles', () => {
  test('shows channel identity only when desktop sidebar is collapsed or mobile project channel is open', () => {
    expect(typeof useSidebarRailed).toBe('function');
    setSidebarRailed(true);

    expect(
      channelIdentityLabel({
        narrow: false,
        sidebarRailed: true,
        projectName: 'cairn',
        coordinatorLabel: 'Coordinator',
      }),
    ).toBe('cairn');
    expect(
      channelIdentityLabel({
        narrow: false,
        sidebarRailed: true,
        projectName: null,
        coordinatorLabel: 'Coordinator',
      }),
    ).toBe('Coordinator');
    expect(
      channelIdentityLabel({
        narrow: false,
        sidebarRailed: false,
        projectName: 'cairn',
        coordinatorLabel: 'Coordinator',
      }),
    ).toBeNull();
    expect(
      channelIdentityLabel({
        narrow: true,
        sidebarRailed: false,
        projectName: 'cairn',
        coordinatorLabel: 'Coordinator',
      }),
    ).toBe('cairn');
    expect(
      channelIdentityLabel({
        narrow: true,
        sidebarRailed: false,
        projectName: null,
        coordinatorLabel: 'Coordinator',
      }),
    ).toBeNull();
    setSidebarRailed(false);
  });

  test('renders task-add project picker only when unscoped with multiple active projects', () => {
    const two = [
      { id: 'p1', name: 'cairn' },
      { id: 'p2', name: 'relay' },
    ];
    expect(tasksAddProjectPickerVisible(two, null)).toBe(true);
    expect(tasksAddProjectPickerVisible(two, 'p1')).toBe(false);
    expect(tasksAddProjectPickerVisible([{ id: 'p1', name: 'cairn' }], null)).toBe(false);
    expect(resolveTargetProjectId('p2', null)).toBe('p2');
    expect(resolveTargetProjectId(null, 'p1')).toBe('p1');
  });

  test('formats per-route document titles while preserving Coordinator home attention count', () => {
    expect(attentionTitle(0, null)).toBe('Cairn');
    expect(attentionTitle(3, null)).toBe('(3) Cairn');
    expect(attentionTitle(0, 'cairn')).toBe('cairn · Cairn');
    expect(attentionTitle(2, 'Settings')).toBe('(2) Settings · Cairn');

    expect(routeTitleLabel('/app', '?project=p1&chat=1', 'cairn', enT)).toBe('cairn');
    expect(routeTitleLabel('/app', '', null, enT)).toBeNull();
    expect(routeTitleLabel('/app/settings/routing', '', null, enT)).toBe('Settings');
    expect(routeTitleLabel('/app/usage', '', null, enT)).toBe('Usage');
    expect(routeTitleLabel('/app/project/new', '', null, enT)).toBe('New project');
    expect(routeTitleLabel('/app/project/p1/settings', '', 'cairn', enT)).toBe('cairn');
    expect(routeTitleLabel('/app/project/p1/settings', '', null, enT)).toBe('Project settings');

    const homeSrc = readFileSync(resolve(import.meta.dirname, '../src/board/home-c.tsx'), 'utf8');
    expect(homeSrc).toContain('useSidebarRailed');
    expect(homeSrc).toContain('channel-identity');
    expect(homeSrc).toContain('CoordinatorGlyph');
    expect(homeSrc).toContain('resolveTargetProjectId');

    const addInputSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/tasks-add-input.tsx'),
      'utf8',
    );
    expect(addInputSrc).toContain('tasks-add-project');
    expect(addInputSrc).toContain('tasksAddProjectPickerVisible');
  });
});
