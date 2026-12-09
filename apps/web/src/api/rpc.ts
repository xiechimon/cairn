import { type ClientResponse, hc } from 'hono/client';
import type { AppType } from '../../../server/src/app.js';
import { api } from './client.js';

async function rpcFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? `${input.pathname}${input.search}`
        : input.url;
  const method = (init?.method ?? 'GET').toUpperCase();
  const body =
    typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : init?.body;
  const signal = init?.signal ?? undefined;
  let data: unknown;
  switch (method) {
    case 'GET':
      data = signal === undefined ? await api.get(path) : await api.get(path, signal);
      break;
    case 'POST':
      data =
        signal !== undefined
          ? await api.post(path, body, signal)
          : body !== undefined
            ? await api.post(path, body)
            : await api.post(path);
      break;
    case 'PUT':
      data = body === undefined ? await api.put(path) : await api.put(path, body);
      break;
    case 'PATCH':
      data = body === undefined ? await api.patch(path) : await api.patch(path, body);
      break;
    case 'DELETE':
      data = body === undefined ? await api.del(path) : await api.del(path, body);
      break;
    default:
      data = signal === undefined ? await api.get(path) : await api.get(path, signal);
  }
  return {
    ok: true,
    status: data === undefined ? 204 : 200,
    statusText: 'OK',
    json: async () => data,
  } as Response;
}

export const rpcClient = hc<AppType>('', { fetch: rpcFetch });

export type RpcOk<T> =
  T extends ClientResponse<infer R, infer S, 'json'>
    ? S extends 200 | 201 | 202
      ? R
      : never
    : never;

export async function unwrapRpc<T extends ClientResponse<unknown, number, string>>(
  call: Promise<T>,
): Promise<RpcOk<T>> {
  const res = await call;
  if (res.status === 204) return undefined as RpcOk<T>;
  return (await res.json()) as RpcOk<T>;
}
