import assert from 'node:assert/strict';
import test from 'node:test';
import coordinatorTurnFailure from './journeys/coordinator-turn-failure.mjs';

test('coordinatorTurnFailure walks the trace tab in place and waits for persistence before reloading', async () => {
  const events = [];
  let persisted = false;
  let visibleAfterReload = true;
  let timer = null;

  const responseFor = (method, url, ok) => ({
    request: () => ({ method: () => method }),
    url: () => url,
    ok: () => ok,
  });

  const makeMockWindow = () => {
    let waiter = null;
    let href = 'http://127.0.0.1:4321/app';
    const notify = () => {
      if (!waiter || !persisted) return;
      const nonMatching = [
        responseFor('GET', 'http://127.0.0.1:4321/api/teams/t1/chief/threads', true),
        responseFor('POST', 'http://127.0.0.1:4321/api/todos', true),
        responseFor('POST', 'http://127.0.0.1:4321/api/teams/t1/chief/threads', false),
      ];
      for (const candidate of nonMatching) {
        assert.equal(
          waiter.predicate(candidate),
          false,
          `unexpected match for ${candidate.request().method()} ${candidate.url()} ok=${candidate.ok()}`,
        );
      }
      const match = responseFor('POST', 'http://127.0.0.1:4321/api/teams/t1/chief/threads', true);
      if (waiter.predicate(match)) {
        const done = waiter.resolve;
        waiter = null;
        done(match);
      }
    };

    const control = (testId) => {
      const node = {
        waitFor: async () => {},
        innerText: async () =>
          testId === 'run-trace-inspector'
            ? 'Error model_error "Failed to fetch team settings"'
            : '',
        getAttribute: async () => 'true',
        getByText: () => ({ first: () => ({ waitFor: async () => {} }) }),
        click: async () => {
          if (testId === 'run-trace-link') {
            events.push('trace-opened');
            href = 'http://127.0.0.1:4321/app?trace=1&run=turn-1';
          } else if (testId === 'chief-status-mark-button') {
            events.push('trace-opened');
            href = 'http://127.0.0.1:4321/app?trace=1';
          }
        },
        first: () => node,
      };
      return node;
    };

    return {
      url: () => href,
      evaluate: async () => null,
      goto: async () => {},
      getByTestId: (testId) => control(testId),
      getByText: () => ({
        first: () => ({
          waitFor: async () => {
            if (!visibleAfterReload) {
              throw new Error('optimistic message disappeared after reload before persistence');
            }
          },
        }),
      }),
      locator: () => ({
        last: () => ({ locator: () => ({ first: () => control('run-trace-row') }) }),
      }),
      waitForURL: async (pattern) => {
        assert.match(href, pattern);
      },
      keyboard: {
        type: async () => {},
        press: async (key) => {
          if (key === 'Escape') {
            events.push('trace-closed');
            href = 'http://127.0.0.1:4321/app';
            return;
          }
          assert.equal(key, 'Enter');
          timer = setTimeout(() => {
            events.push('post-resolved');
            persisted = true;
            notify();
          }, 40);
        },
      },
      waitForResponse: (predicate) =>
        new Promise((resolve) => {
          waiter = { predicate, resolve };
          notify();
        }),
      reload: async () => {
        events.push('reload-called');
        if (!persisted) visibleAfterReload = false;
      },
      screenshot: async () => {},
    };
  };

  try {
    await coordinatorTurnFailure({
      window: makeMockWindow(),
      mode: 'remote-server',
      evidenceDir: '.',
    });
    assert.deepEqual(events, [
      'post-resolved',
      'reload-called',
      'trace-opened',
      'trace-closed',
      'trace-opened',
      'trace-closed',
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
});
