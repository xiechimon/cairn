import {
  AGENT_BROWSER_UNAVAILABLE_PREFIX,
  type ComputerCall,
  type ComputerFrame,
  type ComputerTool,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { createComputerDispatcher } from '../src/computer/dispatch.js';
import type { ComputerProvider, ScopedComputerProviders } from '../src/computer/provider.js';

const FAST = { flushMs: 20, heartbeatMs: 5_000, retryBaseMs: 5, retryMaxMs: 20, cairnOrigins: [] };

function recordingProvider(started: string[]): ComputerProvider {
  return {
    async execute(request) {
      started.push(request.argv.join(' '));
      return (async function* () {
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
}

function browserCall(tool: ComputerTool, params: Record<string, unknown>): ComputerCall {
  return {
    callId: 'a'.repeat(64),
    stepId: 'step-1',
    tool,
    params,
    deadlineAt: Date.now() + 60_000,
    scopeKey: 'chief:c1',
    computerGrant: 'browser',
  };
}

describe('browser calls never start a second browser', () => {
  test.each([
    ['browser_navigate', { url: 'https://example.com' }],
    ['browser_snapshot', {}],
    ['browser_act', { actions: [{ kind: 'click', ref: '@e1' }] }],
  ] as const)(
    '%s with no paired Chrome ends with the setup text and starts nothing',
    async (tool, params) => {
      const started: string[] = [];
      const frames: ComputerFrame[] = [];
      const computer: ScopedComputerProviders = {
        forScope: () => recordingProvider(started),
        async killAll() {},
      };
      const dispatcher = createComputerDispatcher({
        client: {
          async computerFrames(_callId, body) {
            frames.push(...body.frames);
            return { ok: true as const, cancelled: false };
          },
        },
        computer,
        ...FAST,
      });
      await dispatcher.dispatch(browserCall(tool, params));
      expect(started).toEqual([]);
      expect(frames.find((frame) => frame.kind === 'error')).toMatchObject({
        message: `${AGENT_BROWSER_UNAVAILABLE_PREFIX}the agent browser is not installed on this computer yet. It is installed automatically; try again shortly`,
        delivery: 'not_delivered',
      });
    },
  );
});
