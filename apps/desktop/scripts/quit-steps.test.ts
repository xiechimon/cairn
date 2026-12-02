import { describe, expect, it, vi } from 'vitest';
import { finishQuit } from '../src/quit-steps.js';

describe('finishQuit', () => {
  it('stops helpers and server in parallel before applying a pending update', async () => {
    const order: string[] = [];
    let releaseHelpers: () => void = () => {};
    let serverStartedWhileHelpersPending = false;

    const stopHelpers = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push('helpers:start');
          releaseHelpers = () => {
            order.push('helpers:end');
            resolve();
          };
        }),
    );
    const stopOwnServer = vi.fn(async () => {
      order.push('server:start');
      serverStartedWhileHelpersPending = !order.includes('helpers:end');
      order.push('server:end');
    });
    const applyUpdate = vi.fn(async () => {
      order.push('update:start');
    });

    const quitting = finishQuit({
      stopHelpers,
      stopOwnServer,
      rollingBack: () => false,
      applyUpdate,
    });

    await Promise.resolve();
    expect(stopHelpers).toHaveBeenCalledTimes(1);
    expect(stopOwnServer).toHaveBeenCalledTimes(1);
    expect(serverStartedWhileHelpersPending).toBe(true);
    expect(applyUpdate).not.toHaveBeenCalled();

    releaseHelpers();
    await quitting;
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    expect(order.indexOf('helpers:end')).toBeLessThan(order.indexOf('update:start'));
    expect(order.indexOf('server:end')).toBeLessThan(order.indexOf('update:start'));
  });
});
