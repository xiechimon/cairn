import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { coordinatorMachine, MachineChip } from '../src/board/machines-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type { MachineRow } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

const machine = (overrides: Partial<MachineRow> & { id: string; name: string }): MachineRow => ({
  kind: 'remote',
  online: false,
  ...overrides,
});

describe('coordinatorMachine', () => {
  test('prefers an online default runner over an offline local machine or offline chief host', () => {
    const mini = machine({
      id: 'm-mini',
      name: "Ian's Mac mini",
      kind: 'local',
      online: false,
      chiefHost: true,
    });
    const linux = machine({
      id: 'm-linux',
      name: 'tw-dev',
      kind: 'remote',
      online: true,
      isDefault: true,
    });
    const otherOffline = machine({ id: 'm-old', name: 'old-box', kind: 'remote', online: false });

    expect(coordinatorMachine([mini, otherOffline, linux])?.id).toBe('m-linux');

    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(TooltipProvider, {
          children: createElement(MachineChip, {
            machines: [mini, otherOffline, linux],
            open: false,
            onToggle: () => {},
          }),
        }),
      }),
    );
    expect(html).toContain('执行机 · tw-dev · 2 台离线');
    expect(html).not.toContain("Ian's Mac mini");
  });

  test('prefers an online default runner over another online local machine when chiefHost is unset', () => {
    const localOnline = machine({ id: 'm-local', name: 'MacBook', kind: 'local', online: true });
    const remoteDefault = machine({
      id: 'm-default',
      name: 'tw-dev',
      kind: 'remote',
      online: true,
      isDefault: true,
    });
    expect(coordinatorMachine([localOnline, remoteDefault])?.id).toBe('m-default');
  });

  test('prefers an online chiefHost when present and falls back to any online machine before offline local', () => {
    const offlineLocal = machine({ id: 'm-mini', name: 'Mini', kind: 'local', online: false });
    const onlineRemote = machine({ id: 'm-rem', name: 'tw-dev', kind: 'remote', online: true });
    expect(coordinatorMachine([offlineLocal, onlineRemote])?.id).toBe('m-rem');

    const onlineChief = machine({
      id: 'm-chief',
      name: 'studioMac',
      kind: 'local',
      online: true,
      chiefHost: true,
    });
    expect(coordinatorMachine([offlineLocal, onlineRemote, onlineChief])?.id).toBe('m-chief');
  });

  test('falls back cleanly when every machine is offline', () => {
    const a = machine({ id: 'm-a', name: 'Alpha', kind: 'remote', online: false });
    const b = machine({ id: 'm-b', name: 'Beta', kind: 'local', online: false });
    const c = machine({ id: 'm-c', name: 'Gamma', kind: 'remote', online: false, isDefault: true });
    expect(coordinatorMachine([a, b, c])?.id).toBe('m-c');
    expect(coordinatorMachine([a, b])?.id).toBe('m-b');
    expect(coordinatorMachine([a])?.id).toBe('m-a');
    expect(coordinatorMachine([])).toBeNull();
  });
});
