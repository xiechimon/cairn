import { CHIEF_REMOTE_TOOLS } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { MachineApiError, MachineClient } from '../src/machine-client.js';
import { stepRemoteToolExecutor } from '../src/step-remote-tools.js';

function stubFetch(responses: { status: number; body: unknown }[]): {
  fetchImpl: typeof fetch;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  let i = 0;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    calls.push({ url, init: init ?? {} });
    const rsp = responses[Math.min(i, responses.length - 1)]!;
    i += 1;
    return new Response(JSON.stringify(rsp.body), {
      status: rsp.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('MachineClient.relayTool (remoteTools relay client half)', () => {
  test('success: POST {name, params} + Bearer → returns text', async () => {
    const { fetchImpl, calls } = stubFetch([{ status: 200, body: { text: '{"ok":true}' } }]);
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    const out = await client.relayTool('step-1', 'create_todo', {
      projectId: 'p',
      title: 't',
      spec: 's',
    });
    expect(out).toBe('{"ok":true}');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://s/api/machine/tool/step-1');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      name: 'create_todo',
      params: { projectId: 'p', title: 't', spec: 's' },
    });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  test('a tool call id is sent with the call, and an explicit timeout replaces the default one', async () => {
    const { fetchImpl, calls } = stubFetch([{ status: 200, body: { text: 'ok' } }]);
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    await client.relayTool(
      'step-1',
      'browser_navigate',
      { url: 'https://example.test' },
      {
        toolCallId: 'call-9',
        timeoutMs: 60_000,
      },
    );
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      name: 'browser_navigate',
      params: { url: 'https://example.test' },
      toolCallId: 'call-9',
    });
    await client.relayTool('step-1', 'create_todo', {});
    expect(JSON.parse(calls[1]!.init.body as string)).not.toHaveProperty('toolCallId');
  });

  test('a slow answer is not cut off at the default timeout when a longer one is given', async () => {
    const slow = (async (_input: unknown, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (init?.signal?.aborted) throw new Error('aborted');
      return new Response(JSON.stringify({ text: 'late' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const client = new MachineClient({
      serverUrl: 'http://s',
      getToken: () => 'tok',
      fetchImpl: slow,
    });
    await expect(
      client.relayTool('s', 'request_takeover', {}, { timeoutMs: 10 }),
    ).rejects.toThrow();
    expect(await client.relayTool('s', 'request_takeover', {}, { timeoutMs: 5_000 })).toBe('late');
  });

  test('non-replaySafe 4xx rejection → throws MachineApiError on the first try without retry', async () => {
    const { fetchImpl, calls } = stubFetch([{ status: 400, body: { error: 'bad params' } }]);
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    let err: unknown;
    try {
      await client.relayTool('step-1', 'create_todo', {});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MachineApiError);
    expect((err as MachineApiError).message).toContain('bad params');
    expect(calls).toHaveLength(1);
  });

  test('a long rejection body reaches the caller intact instead of truncating at 200 chars', async () => {
    const body = `messageIds omitted, but 3 owner messages in this turn could be this task's request:\n${'- m1234567890123456789012: preview words\n'.repeat(10)}`;
    expect(body.length).toBeGreaterThan(400);
    const { fetchImpl } = stubFetch([{ status: 400, body: { error: body } }]);
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    await expect(client.relayTool('step-1', 'create_todo', {})).rejects.toMatchObject({
      message: `machine api 400: ${body}`,
    });
  });

  test('a replay-safe call retried after a timeout returns the retry result', async () => {
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts += 1;
      if (attempts === 1)
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return new Response(JSON.stringify({ text: 'saved' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    expect(await client.relayTool('step-1', 'update_memory', {}, { replaySafe: true })).toBe(
      'saved',
    );
    expect(attempts).toBe(2);
  }, 5_000);

  test('a non-replay-safe timeout reports an unknown outcome instead of a bare failure', async () => {
    const fetchImpl = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    await expect(client.relayTool('step-1', 'create_todo', {})).rejects.toThrow(
      /may already have taken effect/,
    );
  });

  test('a replay-safe call that times out on every attempt says to treat it as not done and that a repeat is safe', async () => {
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts += 1;
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    const failure = await client
      .relayTool('step-1', 'update_memory', {}, { replaySafe: true })
      .then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    expect(failure).toMatch(/treat it as not done.*a repeat never takes effect twice/);
    expect(failure).not.toMatch(/may already have taken effect/);
    expect(attempts).toBe(3);
  }, 10_000);

  test('a Coordinator notify_user whose relay times out is sent again and returns the answer of the repeat', async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1)
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return new Response(JSON.stringify({ text: '{"notified":true,"duplicate":true}' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const execute = stepRemoteToolExecutor({
      client: new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl }),
      stepId: 'step-1',
      cwd: process.cwd(),
      remoteTools: CHIEF_REMOTE_TOOLS,
      askChannel: { available: false, ask: async () => '' },
      attachFiles: false,
      verifyEvidence: null,
    });
    expect(await execute('notify_user', { message: 'The export failed.' })).toBe(
      '{"notified":true,"duplicate":true}',
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
  }, 5_000);

  test('replaySafe 4xx rejection → also not retried (only 5xx/transient retried)', async () => {
    const { fetchImpl, calls } = stubFetch([{ status: 404, body: { error: 'not found' } }]);
    const client = new MachineClient({ serverUrl: 'http://s', getToken: () => 'tok', fetchImpl });
    await expect(
      client.relayTool('step-1', 'todos', {}, { replaySafe: true }),
    ).rejects.toBeInstanceOf(MachineApiError);
    expect(calls).toHaveLength(1);
  });
});
