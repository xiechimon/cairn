import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { ComputerPresence } from '@cairn/shared';
import { openCaptureHelper } from './capture-helper.js';
import type { ComputerDesktops, ComputerKind } from './desktops.js';
import {
  type ComputerExecuteRequest,
  type ComputerProvider,
  ComputerRefusal,
  type ScopedComputerProviders,
} from './provider.js';
import { createRfbScreenServer, type RfbScreenServer } from './rfb-server.js';

const NO_SHELL = 'This computer shows its screen only; run commands on another computer';

const screenOnlyProvider: ComputerProvider = {
  execute: (_request: ComputerExecuteRequest) => Promise.reject(new ComputerRefusal(NO_SHELL)),
  listFiles: () => Promise.reject(new ComputerRefusal(NO_SHELL)),
  readFile: () => Promise.reject(new ComputerRefusal(NO_SHELL)),
  writeFile: () => Promise.reject(new ComputerRefusal(NO_SHELL)),
  killAll: () => Promise.resolve(),
};

export interface RealScreenOptions {
  helperBinary: string;
  shell?: ComputerProvider;
  socketRoot?: string;
  server?: RfbScreenServer;
}

export function realScreenAvailable(helperBinary: string | undefined): helperBinary is string {
  return helperBinary !== undefined && helperBinary !== '' && existsSync(helperBinary);
}

export class RealScreen implements ComputerDesktops, ScopedComputerProviders {
  readonly kind: ComputerKind = 'host';
  private readonly server: RfbScreenServer;
  private readonly root: string;
  private started: Promise<void> | undefined;

  constructor(private readonly options: RealScreenOptions) {
    this.server =
      options.server ??
      createRfbScreenServer({
        openFeed: () => openCaptureHelper({ binary: options.helperBinary }),
        name: 'Cairn',
      });
    this.root = options.socketRoot ?? join(tmpdir(), `cairn-screen-${userInfo().uid}`);
  }

  start(): Promise<void> {
    this.started ??= (async () => {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      chmodSync(this.root, 0o700);
      await this.server.listen(this.socketPath('', 'view'), 'view');
      await this.server.listen(this.socketPath('', 'control'), 'control');
    })();
    return this.started;
  }

  missingPrograms(): string[] {
    return [];
  }

  forScope(): ComputerProvider {
    return this.options.shell ?? screenOnlyProvider;
  }

  killAll(): Promise<void> {
    return this.options.shell?.killAll() ?? Promise.resolve();
  }

  async hold(): Promise<() => void> {
    await this.start();
    return () => {};
  }

  socketPath(_scopeKey: string, kind: 'view' | 'control'): string {
    return join(this.root, kind === 'view' ? 'view.sock' : 'control.sock');
  }

  sweep(): Promise<void> {
    return Promise.resolve();
  }

  presence(): Promise<ComputerPresence[]> {
    return Promise.resolve([]);
  }

  subscribe(): () => void {
    return () => {};
  }

  close(): void {
    void this.server.close();
  }
}
