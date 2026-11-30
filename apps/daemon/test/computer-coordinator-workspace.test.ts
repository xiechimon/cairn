import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComputerCall, ComputerFrame } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { createCoordinatorWorkspaceRunner } from '../src/computer/coordinator-workspace.js';
import { createComputerDispatcher } from '../src/computer/dispatch.js';
import { testTempDir } from './test-temp-dir.js';

function callOf(tool: 'bash' | 'edit', params: Record<string, unknown>): ComputerCall {
  return {
    callId: `call-${tool}-${Math.random().toString(16).slice(2, 10)}`,
    stepId: 'step-1',
    tool,
    params,
    deadlineAt: Date.now() + 60_000,
    coordinatorWorkspace: { conversationId: 'build-1' },
  };
}

describe('Coordinator workspace tools on the runner', () => {
  test('runs bash and edit in the conversation folder and posts the result', async () => {
    const root = realpathSync(testTempDir('coordinator-workspace-'));
    const frames: ComputerFrame[] = [];
    const dispatcher = createComputerDispatcher({
      client: {
        computerFrames: async (_callId, body) => {
          frames.push(...body.frames);
          return { ok: true, cancelled: false };
        },
      },
      cairnOrigins: [],
      coordinatorWorkspace: createCoordinatorWorkspaceRunner({
        workspace: undefined,
        workspacesRoot: root,
        machineName: 'test',
      }),
    });

    await dispatcher.dispatch(callOf('bash', { command: 'echo hi && pwd' }));
    const shell = frames.find((frame) => frame.kind === 'done');
    expect(shell).toMatchObject({ kind: 'done' });
    expect(shell?.kind === 'done' ? shell.text : '').toContain('hi');
    expect(shell?.kind === 'done' ? shell.text : '').toContain(join(root, 'build-1'));

    writeFileSync(join(root, 'build-1', 'README.md'), '# Demo\n');
    frames.length = 0;
    await dispatcher.dispatch(
      callOf('edit', {
        path: 'README.md',
        edits: [{ oldText: '# Demo\n', newText: '# Demo\nA line from the Coordinator.\n' }],
      }),
    );
    expect(frames.find((frame) => frame.kind === 'done')).toMatchObject({ kind: 'done' });
    expect(readFileSync(join(root, 'build-1', 'README.md'), 'utf8')).toBe(
      '# Demo\nA line from the Coordinator.\n',
    );
    await dispatcher.close();
  });
});
