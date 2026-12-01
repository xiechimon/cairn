import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { ComputerPresence } from '@cairn/shared';
import { openCaptureHelper } from './capture-helper.js';
import {
  type ComputerExecuteRequest,
  type ComputerProvider,
  ComputerRefusal,
  type ScopedComputerProviders,
} from './provider.js';
import { realDisplayPresent } from './real-display.js';
import { createRfbScreenServer, type RfbScreenServer } from './rfb-server.js';
import { ScreenUnavailable } from './screen-unavailable.js';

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
  unreachableReason?: () => Promise<string | null>;
  shell?: ComputerProvider;
  socketRoot?: string;
  server?: RfbScreenServer;
}

export function computerMachineName(scopeKey: string): string {
  if (scopeKey === '') throw new Error('Computer scope key is empty');
  return `cairn-computer-${createHash('sha256').update(scopeKey).digest('hex').slice(0, 40)}`;
}

export function realScreenHelper(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const binary = env.CAIRN_CAPTURE_HELPER;
  if (binary === undefined || binary === '' || !existsSync(binary)) return null;
  if (platform === 'darwin') return binary;
  if (platform === 'linux') return realDisplayPresent(env) ? binary : null;
  if (platform === 'win32') return env.SESSIONNAME === undefined ? null : binary;
  return null;
}

export class RealScreen implements ScopedComputerProviders {
  private readonly server: RfbScreenServer;
  private readonly root: string;
  private started: Promise<void> | undefined;

  constructor(private readonly options: RealScreenOptions) {
    this.server =
      options.server ??
      createRfbScreenServer({
        openFeed: async () => {
          const reason = (await options.unreachableReason?.()) ?? null;
          if (reason !== null) throw new ScreenUnavailable(reason, 'no-display');
          return openCaptureHelper({ binary: options.helperBinary });
        },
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
