import { expect, test, vi } from 'vitest';
import { MachineApiError, MachineClient } from '../src/machine-client.js';

test('claim clients keep their own generation on every request after same-machine reclaim', async () => {
  const requests: { url: URL; body: unknown }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.includes('/upload-urls/')) return Response.json({ uploads: [] });
    if (url.pathname.includes('/tool/')) return Response.json({ ok: true, text: 'ok' });
    if (url.pathname.includes('/stop')) return Response.json({ discard: null });
    if (url.pathname.includes('/steer')) return Response.json({ content: null, ok: true });
    return Response.json({ ok: true });
  });
  const base = new MachineClient({ serverUrl: 'https://server.test', fetchImpl });
  const first = base.forClaim('step', 1);
  const second = base.forClaim('step', 2);
  for (const client of [first, second, first]) {
    await client.heartbeat('step');
    await client.transcriptDelta('step', 'text');
    await client.relayTool('step', 'thread_report', { line: 'report' });
    await client.uploadUrls('step', []);
    await client.steer('step');
    await client.steerAck?.('step');
    await client.stop('step');
    await client.done('step', { status: 'failed', generation: 999, errorMessage: 'fixture' });
  }
  expect(requests.map(({ url }) => url.searchParams.get('generation'))).toEqual([
    ...Array(8).fill('1'),
    ...Array(8).fill('2'),
    ...Array(8).fill('1'),
  ]);
  expect(
    requests.filter(({ url }) => url.pathname.includes('/done/')).map(({ body }) => body),
  ).toEqual(
    [1, 2, 1].map((generation) => ({ status: 'failed', generation, errorMessage: 'fixture' })),
  );
  expect(() => first.forClaim('other', 2)).toThrow('claim');
});

test('MachineClient done and token retry transient network failures with backoff but never HTTP 503', async () => {
  let doneAttempts = 0;
  let tokenAttempts = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes('/token/')) {
      tokenAttempts += 1;
      if (tokenAttempts < 2) throw new TypeError('fetch failed');
      return Response.json({
        provider: null,
        secrets: {},
        git: null,
      });
    }
    doneAttempts += 1;
    if (doneAttempts < 3) throw new TypeError('fetch failed');
    return Response.json({ ok: true });
  });
  const client = new MachineClient({
    serverUrl: 'https://server.test',
    fetchImpl,
    doneRetryDelaysMs: [1, 1, 1],
  });
  await client.token('step-net');
  await client.done('step-net', { status: 'success' });
  expect(tokenAttempts).toBe(2);
  expect(doneAttempts).toBe(3);

  let httpAttempts = 0;
  const httpClient = new MachineClient({
    serverUrl: 'https://server.test',
    fetchImpl: async () => {
      httpAttempts += 1;
      return new Response('restarting', { status: 503 });
    },
    doneRetryDelaysMs: [1, 1, 1],
  });
  await expect(httpClient.done('step-503', { status: 'success' })).rejects.toBeInstanceOf(
    MachineApiError,
  );
  expect(httpAttempts).toBe(1);
});

test('MachineClient step stream relays attach an AbortSignal timeout so stalled requests cannot freeze the event loop', async () => {
  const seenSignals: { path: string; hasSignal: boolean }[] = [];
  const client = new MachineClient({
    serverUrl: 'https://server.test',
    fetchImpl: async (input, init) => {
      seenSignals.push({
        path: new URL(String(input)).pathname,
        hasSignal: init?.signal instanceof AbortSignal,
      });
      return Response.json({ ok: true });
    },
  });
  await client.tool('step-t', { id: 'tc-1', name: 'exec', arguments: { command: 'ls' } });
  await client.transcriptDelta('step-t', 'hi');
  await client.thinkingDelta('step-t', 'think');
  await client.transcriptRow('step-t', {
    id: 'row-1',
    role: 'assistant',
    content: [{ type: 'text', text: 'hi' }],
    createdAt: 1,
  });
  await client.activity('step-t', { phase: 'tool', tool: 'exec' });
  await client.agentTodo('step-t', { items: [{ text: 'a', state: 'doing' }] });
  await client.backgroundTask('step-t', {
    taskId: 'bg-1',
    type: 'agent',
    description: 'scan',
    status: 'running',
    startedAt: 1,
  });
  expect(seenSignals.every((s) => s.hasSignal)).toBe(true);
});
