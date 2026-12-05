import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fetchHcTaskBinding, hcTerminalWsUrl, mintHcTerminalTicket } from '../src/api/hc.js';

describe('hc web client helpers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  test('builds encoded ws:// and wss:// URLs from window.location', () => {
    vi.stubGlobal('window', {
      location: {
        protocol: 'https:',
        host: 'cairn.example.com:8443',
      },
    });
    expect(hcTerminalWsUrl('t1', 'macbook/t4', 'tk+1/2')).toBe(
      'wss://cairn.example.com:8443/api/teams/t1/hc/terminals/macbook%2Ft4/ws?ticket=tk%2B1%2F2',
    );

    vi.stubGlobal('window', {
      location: {
        protocol: 'http:',
        host: '127.0.0.1:8787',
      },
    });
    expect(hcTerminalWsUrl('t1', 't9', 'abc')).toBe(
      'ws://127.0.0.1:8787/api/teams/t1/hc/terminals/t9/ws?ticket=abc',
    );
  });

  test('fetches bound task info and returns null on 404 or missing binding', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            binding: {
              teamId: 't1',
              taskId: 'todo-1',
              terminalTarget: 'macbook/t4',
              machine: 'macbook',
              harness: 'claude',
              oscStatus: { state: 'working' },
              humanIntervened: false,
              lastTailOutput: null,
              latestReport: null,
              updatedAt: 100,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(new Response('not found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const hit = await fetchHcTaskBinding('t1', 'todo-1');
    expect(hit?.terminalTarget).toBe('macbook/t4');
    expect(hit?.harness).toBe('claude');

    const missing = await fetchHcTaskBinding('t1', 'todo-missing');
    expect(missing).toBeNull();
  });

  test('mints single-use terminal ticket with cols and rows', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ticket: 'tk-1', expiresAt: 99999 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await mintHcTerminalTicket('t1', 'macbook/t4', 100, 32);
    expect(res.ticket).toBe('tk-1');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/teams/t1/hc/terminals/macbook%2Ft4/ticket',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ cols: 100, rows: 32 }),
      }),
    );
  });
});
