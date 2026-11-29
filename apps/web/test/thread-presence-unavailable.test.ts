import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { useClientPresence } from '../src/pwa/thread-presence.js';
import { installPresenceDom } from './presence-dom.js';

vi.mock('../src/api/client.js', () => ({
  api: {
    post: vi.fn(),
    del: vi.fn(),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    root = null;
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test('presence initializes without crypto or storage and silently tolerates unavailable requests', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  vi.stubGlobal('crypto', undefined);
  vi.mocked(api.post).mockRejectedValue(new Error('Offline'));
  vi.mocked(api.del).mockRejectedValue(new Error('Offline'));
  const { host } = installPresenceDom({ localStorage: 'throws' });

  function Probe() {
    useClientPresence('team', true);
    return null;
  }

  root = createRoot(host as HTMLElement);
  await act(async () => {
    root?.render(createElement(Probe));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(api.post).toHaveBeenCalledWith('/api/teams/team/presence', {
    clientId: expect.any(String),
    kind: 'web',
    focused: true,
    activeThreadId: null,
    screenLocked: false,
    systemIdleSec: expect.any(Number),
    canNotify: false,
    seq: expect.any(Number),
  });
  await act(async () => {
    root?.unmount();
    root = null;
  });
  expect(api.del).toHaveBeenCalledTimes(1);
});
