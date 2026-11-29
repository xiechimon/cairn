import type { DesktopLocalProvider, DesktopProviderImportResult } from '@cairn/shared';
import type { IpcMainInvokeEvent } from 'electron';

type ProviderIpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

export function serveLocalProviderIpc({
  ipc,
  fromMainPage,
  scan,
  importProviders,
}: {
  ipc: { handle(channel: string, listener: ProviderIpcHandler): void };
  fromMainPage: (event: IpcMainInvokeEvent) => boolean;
  scan: () => DesktopLocalProvider[];
  importProviders: (input: unknown) => Promise<DesktopProviderImportResult[]>;
}): void {
  ipc.handle('local-providers:scan', (event) => (fromMainPage(event) ? scan() : []));
  ipc.handle('local-providers:import', (event, input) =>
    fromMainPage(event) ? importProviders(input) : [],
  );
}
