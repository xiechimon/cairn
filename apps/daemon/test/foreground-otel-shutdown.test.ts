import { createServer } from 'node:http';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseOtlpTarget, stepOtelContext } from '@cairn/shared/otel';
import { expect, test, vi } from 'vitest';
import { PiStepSpanSink } from '../src/backend/otel.js';
import { runForeground } from '../src/cli.js';
import { testTempDir } from './test-temp-dir.js';

vi.mock('../src/shell-env.js', () => ({ ensureDaemonShellEnv: async () => {} }));
vi.mock('../src/web-tools.js', () => ({ activateWebTools: () => {} }));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<typeof import('../src/config.js')>()),
  loadDaemonConfig: () => ({
    home: '/tmp/synthetic-otel-foreground',
    workspacesDir: '/tmp',
    serverUrl: 'http://127.0.0.1:0',
  }),
}));
vi.mock('../src/log.js', () => ({
  createDaemonLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    machine: vi.fn(),
    raw: vi.fn(),
  }),
}));

test.each(['SIGTERM', 'SIGINT'] as const)(
  '%s completion waits for the final SDK export',
  async (mode) => {
    let receivedResolve = () => {};
    const received = new Promise<void>((resolve) => {
      receivedResolve = resolve;
    });
    let releaseResolve = () => {};
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const server = createServer(async (request, response) => {
      request.resume();
      receivedResolve();
      await release;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing collector');
    const directory = testTempDir('foreground-otel-');
    const ctx = stepOtelContext(
      directory,
      'step',
      parseOtlpTarget({ CAIRN_OTEL_ENDPOINT: `http://127.0.0.1:${address.port}` })!,
    );
    const sink = new PiStepSpanSink(ctx, { provider: 'synthetic', model: 'model' });
    sink.chat(Date.now(), { finishReason: 'stop' });
    await sink.flush();

    let completed = false;
    const termListeners = process.listeners('SIGTERM');
    const intListeners = process.listeners('SIGINT');
    let failure: unknown;
    const foreground = runForeground({ workspacesDir: join(directory, 'workspaces') })
      .catch((error: unknown) => {
        failure = error;
      })
      .then(() => {
        completed = true;
      });
    const addedListeners = () => {
      const previous = mode === 'SIGTERM' ? termListeners : intListeners;
      return process.listeners(mode).filter((listener) => !previous.includes(listener));
    };
    try {
      for (let i = 0; i < 100 && addedListeners().length === 0; i += 1) {
        await nextTurn();
      }
      const added = addedListeners();
      expect(added).toHaveLength(1);
      added[0]?.(mode);
      await received;
      await nextTurn();
      expect(completed).toBe(false);
      releaseResolve();
      await foreground;
      expect(completed).toBe(true);
      expect(failure).toBeUndefined();
    } finally {
      releaseResolve();
      for (const listener of addedListeners()) listener(mode);
      await foreground;
      vi.clearAllMocks();
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        const prev = signal === 'SIGTERM' ? termListeners : intListeners;
        for (const listener of process.listeners(signal))
          if (!prev.includes(listener)) process.off(signal, listener);
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
