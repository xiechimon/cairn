import { afterEach, describe, expect, test, vi } from 'vitest';
import { bootServer, req, type TestServer } from './helpers.js';

const HEADER_VALUE = 'local-probe';

type Call = { url: string; headers: Headers };
type Reply = { status: number; body: string | object };

function transport(reply: Reply | ((call: Call) => Reply)) {
  const calls: Call[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const call = { url: String(url), headers: new Headers(init?.headers) };
    calls.push(call);
    const result = typeof reply === 'function' ? reply(call) : reply;
    return new Response(
      typeof result.body === 'string' ? result.body : JSON.stringify(result.body),
      { status: result.status, headers: { 'content-type': 'application/json' } },
    );
  });
  vi.stubGlobal('fetch', fetch);
  return calls;
}

async function probe(
  s: TestServer,
  body: Record<string, unknown> = {},
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const response = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers/probe-models`, {
    providerId: 'deepseek',
    baseUrl: 'https://probe.example/v1',
    api: 'openai-completions',
    authHeader: false,
    apiKey: HEADER_VALUE,
    ...body,
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    json: response.headers.get('content-type')?.includes('json') === true ? JSON.parse(text) : {},
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('provider model probe before creation', () => {
  test('reads /models with the pasted key and returns the upstream ids', async () => {
    const s = bootServer();
    const calls = transport({
      status: 200,
      body: { data: [{ id: 'alpha-model', display_name: 'Alpha' }] },
    });

    const result = await probe(s);

    expect(result.status).toBe(200);
    expect(result.json).toEqual({
      status: 'ok',
      models: [{ id: 'alpha-model', name: 'Alpha' }],
      detail: null,
    });
    expect(calls[0]?.url).toBe('https://probe.example/v1/models');
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${HEADER_VALUE}`);
    expect(result.text.includes(HEADER_VALUE)).toBe(false);
  });

  test('a rejected key fails with the provider message and never falls back', async () => {
    const s = bootServer();
    transport({ status: 401, body: { error: { message: 'Invalid API key provided' } } });

    const result = await probe(s);

    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      status: 'failed',
      failure: 'auth',
      httpStatus: 401,
    });
    expect(String(result.json.detail)).toContain('Invalid API key provided');
    expect(result.text.includes(HEADER_VALUE)).toBe(false);
  });

  test('a preset with no model endpoint falls back to its built-in catalog', async () => {
    const s = bootServer();
    transport({ status: 404, body: { error: { message: 'Not Found' } } });

    const result = await probe(s);

    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      status: 'fallback',
      failure: 'not-found',
      httpStatus: 404,
    });
    const models = result.json.models as { id: string }[];
    expect(models.map((model) => model.id)).toContain('deepseek-v4-pro');
  });

  test('an unknown provider with no model endpoint fails instead of inventing models', async () => {
    const s = bootServer();
    transport({ status: 404, body: { error: { message: 'Not Found' } } });

    const result = await probe(s, { providerId: 'relay-without-models' });

    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      status: 'failed',
      failure: 'not-found',
      httpStatus: 404,
    });
    expect(result.json.models).toBeUndefined();
  });
});
