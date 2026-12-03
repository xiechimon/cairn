import type { ComputerRecord } from '@cairn/shared';
import { act, createElement, type ReactNode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { installPresenceDom } from './presence-dom.js';

const seen = vi.hoisted(() => ({
  dismissible: [] as boolean[],
  controlButton: undefined as (() => void) | undefined,
}));

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DialogShell: ({ dismissible, children }: { dismissible?: boolean; children: ReactNode }) => {
    seen.dismissible.push(dismissible ?? true);
    return children;
  },
}));
vi.mock('../src/components/ui/button.js', () => ({
  Button: (props: { onClick?: () => void; 'data-testid'?: string }) => {
    if (props['data-testid'] === 'machine-screen-control') seen.controlButton = props.onClick;
    return null;
  },
}));
vi.mock('../src/components/icon-tooltip.js', () => ({ IconTooltip: () => null }));
vi.mock('../src/components/machine-label.js', () => ({ MachineName: () => null }));
vi.mock('../src/board/computer-screen.js', () => ({ MachineScreenSurface: () => null }));

import { ComputerScreenDialog } from '../src/board/computer-screen-dialog.js';
import { type ComputerControl, useScreenControl } from '../src/board/screen-control.js';
import { I18nProvider } from '../src/i18n/provider.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const computer: ComputerRecord = {
  id: 'comp-1',
  kind: 'machine',
  scopeKey: 'machine:m1',
  state: 'running',
  controlHolder: 'user',
  handoffReason: null,
  machine: { id: 'm1', name: 'omarchy', online: true },
  activity: null,
};

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  seen.dismissible = [];
  seen.controlButton = undefined;
  vi.unstubAllGlobals();
});

test('pressing Give back lets Esc close the screen before the computer confirms the release', async () => {
  const { host, win } = installPresenceDom();
  Object.assign(win, {
    matchMedia: () => ({ matches: false }),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  const released: boolean[] = [];

  function Viewer() {
    const [busy, setBusy] = useState(false);
    const control: ComputerControl = {
      leaseId: 'lease-1',
      busy,
      failed: false,
      controlHeld: true,
      setHeld: (held) => {
        released.push(held);
        setBusy(true);
      },
    };
    const screen = useScreenControl(control);
    return createElement(ComputerScreenDialog, {
      onClose: () => {},
      title: 'omarchy',
      teamId: 't1',
      computer,
      control,
      screen,
    });
  }

  root = createRoot(host as HTMLElement);
  await act(async () => {
    root?.render(createElement(I18nProvider, { initialLocale: 'zh', children: createElement(Viewer) }));
  });
  expect(seen.dismissible.at(-1)).toBe(false);

  await act(async () => seen.controlButton?.());
  expect(released).toEqual([false]);
  expect(seen.dismissible.at(-1)).toBe(true);
});

test('a screen opened already in control keeps its bar and the window controls tucked away', async () => {
  const { host, win } = installPresenceDom();
  const windowControls: boolean[] = [];
  Object.assign(win, {
    matchMedia: () => ({ matches: false }),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    cairnDesktop: { windowControls: { setVisible: (visible: boolean) => windowControls.push(visible) } },
  });

  function Viewer() {
    const control: ComputerControl = {
      leaseId: 'lease-1',
      busy: false,
      failed: false,
      controlHeld: true,
      setHeld: () => {},
    };
    const screen = useScreenControl(control);
    return createElement(ComputerScreenDialog, {
      onClose: () => {},
      title: 'omarchy',
      teamId: 't1',
      computer,
      control,
      screen,
    });
  }

  root = createRoot(host as HTMLElement);
  await act(async () => {
    root?.render(createElement(I18nProvider, { initialLocale: 'zh', children: createElement(Viewer) }));
  });
  expect(windowControls.at(-1)).toBe(false);
});
