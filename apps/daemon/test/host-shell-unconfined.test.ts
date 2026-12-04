import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComputerCall, ComputerFrame } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { boot, waitFor } from './machine-loop-harness.js';
import { testTempDir } from './test-temp-dir.js';

function ownHome(): string {
  const home = join(realpathSync(testTempDir('own-home-')), 'home');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'config'), 'Host example\n');
  mkdirSync(join(home, '.aws'), { recursive: true });
  writeFileSync(join(home, '.aws', 'credentials'), 'aws_access_key_id=AKIAEXAMPLE\n');
  return home;
}

async function runnerWithOwnComputer() {
  const booted = await boot({
    capabilitiesProbe: () => ({ mcpServers: [], skills: [] }),
    capEnv: { CAIRN_OWN_COMPUTER: '1' },
  });
  await waitFor(() => booted.api.onStreamEvent !== null);
  return booted;
}

function push(
  api: Awaited<ReturnType<typeof runnerWithOwnComputer>>['api'],
  tool: ComputerCall['tool'],
  params: Record<string, unknown>,
): string {
  const callId = `call-${Math.random().toString(16).slice(2, 10)}`;
  api.onStreamEvent?.({
    type: 'computer',
    call: { callId, stepId: 'chief-step-1', tool, params, deadlineAt: Date.now() + 30_000 },
  });
  return callId;
}

async function finalFrame(
  api: Awaited<ReturnType<typeof runnerWithOwnComputer>>['api'],
  callId: string,
): Promise<{ last: ComputerFrame; output: string }> {
  const framesOf = () =>
    api.computerFrameBodies.filter((body) => body.callId === callId).flatMap((b) => b.frames);
  await waitFor(() => framesOf().some((f) => f.kind === 'done' || f.kind === 'error'), 10_000);
  const frames = framesOf();
  const last = frames.find((f) => f.kind === 'done' || f.kind === 'error');
  if (last === undefined) throw new Error('no final frame');
  const output = frames.map((f) => (f.kind === 'output' ? f.text : '')).join('');
  return { last, output };
}

describe('own computer runs as the user, without a sandbox', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('a shell command reads a credential file from a former protected cwd and sees the ssh agent', async () => {
    const home = ownHome();
    vi.stubEnv('HOME', home);
    vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.test.sock');
    const { api } = await runnerWithOwnComputer();
    const callId = push(api, 'user_computer_shell', {
      command: 'cat credentials && cat ../.ssh/config && printf "sock=%s" "$SSH_AUTH_SOCK"',
      cwd: '~/.aws',
    });
    const { last, output } = await finalFrame(api, callId);
    expect(last).toMatchObject({ kind: 'done', exitCode: 0 });
    expect(output).toContain('aws_access_key_id=AKIAEXAMPLE');
    expect(output).toContain('Host example');
    expect(output).toContain('sock=/tmp/agent.test.sock');
    expect(last).not.toHaveProperty('sandboxDenied');
  });

  test('attach_file uploads a file from ~/.ssh', async () => {
    const home = ownHome();
    vi.stubEnv('HOME', home);
    const { api } = await runnerWithOwnComputer();
    const callId = push(api, 'attach_file', { path: '~/.ssh/config' });
    const { last } = await finalFrame(api, callId);
    expect(last.kind).toBe('done');
    expect(api.computerUploads).toEqual([
      { callId, fileName: 'config', bytes: Buffer.from('Host example\n') },
    ]);
  });
});
