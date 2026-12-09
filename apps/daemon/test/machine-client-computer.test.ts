import type { ComputerCall, MachineComputerFramesBody } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { NO_COMPUTER_PROVIDER_MESSAGE, rejectComputerCall } from '../src/computer/dispatch.js';
import { MachineClient } from '../src/machine-client.js';

const CALL: ComputerCall = {
  callId: 'a'.repeat(64),
  stepId: 'step-1',
  tool: 'shell',
  params: { command: 'ls' },
  deadlineAt: 1,
};

describe('computer frame request cancellation', () => {
  test('cancelling a frame request reaches the underlying fetch', async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchImpl: typeof fetch = async (_input, init) => {
      observedSignal = init?.signal ?? undefined;
      if (observedSignal) {
        const signal = observedSignal;
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return Response.json({ ok: true, cancelled: false });
    };
    const client = new MachineClient({ serverUrl: 'http://server', fetchImpl });
    const controller = new AbortController();
    const pending = client.computerFrames(
      CALL.callId,
      { frames: [{ kind: 'heartbeat', seq: 1 }] },
      controller.signal,
    );
    controller.abort(new Error('frame request stopped'));
    await expect(pending).rejects.toThrow('frame request stopped');
    expect(observedSignal).toBe(controller.signal);
  });
});

describe('computer calls without a provider', () => {
  test('the daemon answers at once with a not-delivered error so the call is never left waiting', async () => {
    const posts: { path: string; body: MachineComputerFramesBody }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      posts.push({
        path: new URL(String(input)).pathname,
        body: JSON.parse(String(init?.body)) as MachineComputerFramesBody,
      });
      return Response.json({ ok: true, cancelled: false });
    };
    const client = new MachineClient({
      serverUrl: 'http://server',
      getToken: () => 't',
      fetchImpl,
    });
    await rejectComputerCall(client, CALL);
    expect(posts).toEqual([
      {
        path: `/api/machine/computer/${CALL.callId}`,
        body: {
          frames: [
            {
              kind: 'error',
              seq: 1,
              message: NO_COMPUTER_PROVIDER_MESSAGE,
              delivery: 'not_delivered',
            },
          ],
        },
      },
    ]);
  });
});
