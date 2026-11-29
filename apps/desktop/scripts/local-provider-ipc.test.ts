import type { DesktopLocalProvider, DesktopProviderImportResult } from '@cairn/shared';
import { expect, test, vi } from 'vitest';
import { serveLocalProviderIpc } from '../src/local-provider-ipc.js';

const found: DesktopLocalProvider[] = [
  { providerId: 'opencode-go', label: 'OpenCode Go', state: 'ready', source: 'opencode' },
];

function wire(fromMainPage: boolean) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const scan = vi.fn(() => found);
  const importProviders = vi.fn(
    async (): Promise<DesktopProviderImportResult[]> => [
      { providerId: 'opencode-go', status: 'saved', id: 'p1', action: 'created' },
    ],
  );
  serveLocalProviderIpc({
    ipc: { handle: (channel, listener) => handlers.set(channel, listener) },
    fromMainPage: () => fromMainPage,
    scan,
    importProviders,
  });
  return { handlers, scan, importProviders };
}

test('serves scan and import to the main page of a remote server', async () => {
  const { handlers } = wire(true);
  expect(handlers.get('local-providers:scan')?.({})).toEqual(found);
  await expect(
    handlers.get('local-providers:import')?.({}, { teamId: 't1', providerIds: ['opencode-go'] }),
  ).resolves.toEqual([{ providerId: 'opencode-go', status: 'saved', id: 'p1', action: 'created' }]);
});

test('answers nothing to any other page', () => {
  const { handlers, scan, importProviders } = wire(false);
  expect(handlers.get('local-providers:scan')?.({})).toEqual([]);
  expect(handlers.get('local-providers:import')?.({}, { teamId: 't1' })).toEqual([]);
  expect(scan).not.toHaveBeenCalled();
  expect(importProviders).not.toHaveBeenCalled();
});
