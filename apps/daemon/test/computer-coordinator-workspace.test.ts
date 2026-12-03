import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComputerCall, ComputerFrame } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { createCoordinatorWorkspaceRunner } from '../src/computer/coordinator-workspace.js';
import { createComputerDispatcher } from '../src/computer/dispatch.js';
import { testTempDir } from './test-temp-dir.js';

function callOf(tool: 'bash' | 'edit' | 'read', params: Record<string, unknown>): ComputerCall {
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

  test('bash posts nonzero exits and timeouts as failures instead of exit-code-zero success', async () => {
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

    await dispatcher.dispatch(callOf('bash', { command: 'echo NOPE >&2; exit 7' }));
    const nonzero = frames.find((frame) => frame.kind === 'done');
    expect(nonzero?.kind === 'done' ? nonzero.exitCode : undefined).toBe(7);
    expect(nonzero?.kind === 'done' ? nonzero.text : '').toContain('Command exited with code 7');

    frames.length = 0;
    await dispatcher.dispatch(callOf('bash', { command: 'sleep 2', timeoutMs: 20 }));
    const timeout = frames.at(-1);
    expect(timeout?.kind).toBe('error');
    expect(timeout?.kind === 'error' ? timeout.message : '').toContain('Command timed out');
    await dispatcher.close();
  });

  test('read returns a picture the Coordinator made as an image, not an omitted block', async () => {
    const root = realpathSync(testTempDir('coordinator-workspace-'));
    const shotDir = realpathSync(testTempDir('coordinator-shot-'));
    const png = join(shotDir, 'cloak-shot.png');
    writeFileSync(
      png,
      Buffer.from(
        '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
        'hex',
      ),
    );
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

    await dispatcher.dispatch(callOf('read', { path: png }));
    const done = frames.find((frame) => frame.kind === 'done');
    expect(done?.kind === 'done' ? done.text : '').not.toContain('omitted');
    expect(done?.kind === 'done' ? done.images : undefined).toEqual([
      expect.objectContaining({ mimeType: 'image/png' }),
    ]);
    await dispatcher.close();
  });

  test('read tells the Coordinator how to fix an image it cannot return', async () => {
    const root = realpathSync(testTempDir('coordinator-workspace-'));
    const shotDir = realpathSync(testTempDir('coordinator-shot-'));
    const gif = join(shotDir, 'dot.gif');
    writeFileSync(
      gif,
      Buffer.from(
        '47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b',
        'hex',
      ),
    );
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

    await dispatcher.dispatch(callOf('read', { path: gif }));
    const done = frames.find((frame) => frame.kind === 'done');
    expect(done?.kind === 'done' ? done.images : undefined).toBeUndefined();
    expect(done?.kind === 'done' ? done.text : '').toContain('shrink or convert it with bash');
    await dispatcher.close();
  });
});
