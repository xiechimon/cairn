import type {
  ComputerCall,
  ComputerFrame,
  MachineComputerFramesBody,
  MachineComputerFramesResponse,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { createComputerDispatcher } from '../src/computer/dispatch.js';
import type { HostScreen } from '../src/computer/host-screen.js';
import type { ComputerProvider } from '../src/computer/provider.js';
import { MachineApiError, MachineClient } from '../src/machine-client.js';
import { boot, FakeMachineApi, waitFor } from './machine-loop-harness.js';

type Ack = (callId: string, acknowledgement: string) => Promise<MachineComputerFramesResponse>;

function shellCall(callId = 'a'.repeat(64), deadlineAt = Date.now() + 60_000): ComputerCall {
  return {
    callId,
    stepId: 'step-1',
    tool: 'user_computer_shell',
    params: { command: 'echo hi' },
    deadlineAt,
  };
}

function runner(ack: Ack = async () => ({ ok: true, cancelled: false })) {
  const log: string[] = [];
  const frames: ComputerFrame[] = [];
  const acknowledgements: string[] = [];
  const host: ComputerProvider = {
    async execute(request) {
      log.push(`run ${request.argv.at(-1)}`);
      return (async function* () {
        yield { kind: 'stdout' as const, text: 'hi\n' };
        yield { kind: 'exit' as const, code: 0 };
      })();
    },
    async listFiles() {
      return [];
    },
    async readFile() {
      return '';
    },
    async writeFile() {},
    async killAll() {},
  };
  const screen: HostScreen = {
    observe: async () => {
      log.push('observe');
      return { kind: 'done', text: 'screen', images: [] };
    },
    act: async () => ({ kind: 'done', text: 'acted', images: [] }),
    killAll: async () => {},
  };
  const dispatcher = createComputerDispatcher({
    cairnOrigins: [],
    host,
    screen,
    flushMs: 5,
    retryBaseMs: 5,
    retryMaxMs: 20,
    client: {
      acknowledgeComputerCall: async (callId: string, acknowledgement: string) => {
        log.push('ack');
        acknowledgements.push(acknowledgement);
        return ack(callId, acknowledgement);
      },
      computerFrames: async (_callId: string, body: MachineComputerFramesBody) => {
        frames.push(...body.frames);
        return { ok: true as const, cancelled: false };
      },
    },
  });
  return { dispatcher, log, frames, acknowledgements };
}

describe('a computer call is acknowledged before it runs', () => {
  test('the acknowledgement goes first and the call’s own frames follow from frame 2', async () => {
    const mac = runner();
    await mac.dispatcher.dispatch(shellCall());
    expect(mac.log).toEqual(['ack', 'run echo hi']);
    expect(mac.frames.map((frame) => frame.seq)).toEqual(
      mac.frames.map((_frame, index) => index + 2),
    );
    expect(mac.frames.at(-1)).toMatchObject({ kind: 'done', exitCode: 0 });
    await mac.dispatcher.close();
  });

  test.each([
    [409, 'computer call already interrupted'],
    [404, 'computer call not found'],
  ])('an acknowledgement answered %i runs nothing, then or on a repeat', async (status, body) => {
    const mac = runner(async () => {
      throw new MachineApiError(status, JSON.stringify({ error: body }));
    });
    await mac.dispatcher.dispatch(shellCall());
    await mac.dispatcher.dispatch(shellCall());
    expect(mac.log).toEqual(['ack']);
    expect(mac.frames).toEqual([]);
    await mac.dispatcher.close();
  });

  test('an acknowledgement answered cancelled runs nothing and ends the call as not delivered', async () => {
    const mac = runner(async () => ({ ok: true, cancelled: true }));
    await mac.dispatcher.dispatch(shellCall());
    expect(mac.log).toEqual(['ack']);
    expect(mac.frames).toEqual([
      expect.objectContaining({ kind: 'error', seq: 2, delivery: 'not_delivered' }),
    ]);
    await mac.dispatcher.close();
  });

  test('an acknowledgement whose answer is lost is sent again with the same id, and the call runs once', async () => {
    let attempts = 0;
    const mac = runner(async () => {
      attempts += 1;
      if (attempts <= 2) throw new TypeError('fetch failed');
      return { ok: true, cancelled: false };
    });
    await mac.dispatcher.dispatch(shellCall());
    await mac.dispatcher.dispatch(shellCall());
    expect(mac.log).toEqual(['ack', 'ack', 'ack', 'run echo hi']);
    expect(new Set(mac.acknowledgements).size).toBe(1);
    await mac.dispatcher.close();
  });

  test('an acknowledgement that never gets through stops at the deadline and runs nothing', async () => {
    const mac = runner(async () => {
      throw new TypeError('fetch failed');
    });
    await mac.dispatcher.dispatch(shellCall('d'.repeat(64), Date.now() + 150));
    expect(mac.log.length).toBeGreaterThan(1);
    expect(mac.log).not.toContain('run echo hi');
    expect(mac.frames).toEqual([]);
    await mac.dispatcher.close();
  });

  test('each runner process acknowledges under its own id', async () => {
    const first = runner();
    const second = runner();
    await first.dispatcher.dispatch(shellCall());
    await second.dispatcher.dispatch(shellCall('e'.repeat(64)));
    expect(first.acknowledgements[0]).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(first.acknowledgements[0]).not.toBe(second.acknowledgements[0]);
    await first.dispatcher.close();
    await second.dispatcher.close();
  });
});

describe('a call delivered more than once runs once', () => {
  test('a shell call pushed again while it is acknowledged and after it finished', async () => {
    let releaseAck: () => void = () => {};
    const mac = runner(
      () =>
        new Promise((resolve) => {
          releaseAck = () => resolve({ ok: true, cancelled: false });
        }),
    );
    const first = mac.dispatcher.dispatch(shellCall());
    await waitFor(() => mac.log.length === 1);
    await mac.dispatcher.dispatch(shellCall());
    releaseAck();
    await first;
    await mac.dispatcher.dispatch(shellCall());
    expect(mac.log).toEqual(['ack', 'run echo hi']);
    await mac.dispatcher.close();
  });

  test('a replay-safe screen observation pushed again after it finished', async () => {
    const mac = runner();
    const observe: ComputerCall = { ...shellCall('b'.repeat(64)), tool: 'user_computer_observe' };
    await mac.dispatcher.dispatch(observe);
    await mac.dispatcher.dispatch(observe);
    expect(mac.log).toEqual(['ack', 'observe']);
    await mac.dispatcher.close();
  });
});

describe('the runner side of the acknowledgement', () => {
  test('the client acknowledges with frame 1 on the frames endpoint an older server already accepts', async () => {
    const posts: { method: string; path: string; body: unknown; acknowledgement: string | null }[] =
      [];
    const client = new MachineClient({
      serverUrl: 'http://server',
      getToken: () => 't',
      fetchImpl: async (input, init) => {
        posts.push({
          method: init?.method ?? 'GET',
          path: new URL(String(input)).pathname,
          body: JSON.parse(String(init?.body)),
          acknowledgement: new Headers(init?.headers).get('x-cairn-computer-ack'),
        });
        return Response.json({ ok: true, cancelled: true });
      },
    });
    const answer = await client.acknowledgeComputerCall('c'.repeat(64), 'runner-process-1');
    expect(answer).toEqual({ ok: true, cancelled: true });
    expect(posts).toEqual([
      {
        method: 'POST',
        path: `/api/machine/computer/${'c'.repeat(64)}`,
        body: { frames: [{ kind: 'heartbeat', seq: 1 }] },
        acknowledgement: 'runner-process-1',
      },
    ]);
  });

  test('a runner that acknowledges says so in its presence report', async () => {
    class AckingApi extends FakeMachineApi {
      async acknowledgeComputerCall() {
        return { ok: true as const, cancelled: false };
      }
    }
    const booted = await boot({
      api: new AckingApi(),
      capabilitiesProbe: () => ({ mcpServers: [], skills: [] }),
    });
    await waitFor(() => booted.api.presenceBodies.length > 0);
    const reported = booted.api.presenceBodies.at(-1) as { capabilities?: Record<string, unknown> };
    expect(reported.capabilities?.computerCallAck).toBe(true);
  });
});
