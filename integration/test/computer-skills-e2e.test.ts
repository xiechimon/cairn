import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineJson } from '@cairn/shared';
import { type HostIdentitySources, probeHostIdentity } from '@cairn/shared/host-identity';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadDaemonConfig } from '../../apps/daemon/src/config.js';
import { createDaemonLogger } from '../../apps/daemon/src/log.js';
import type { MachineHandle } from '../../apps/daemon/src/machine-loop.js';
import { saveMachineJson, statePaths } from '../../apps/daemon/src/state.js';
import { makeTestTempDir } from '../../scripts/test-tmpdir.mjs';
import {
  api,
  bootRealServer,
  type RealServer,
  runTestDaemon,
  seedWorld,
  updateSessionPolicy,
  waitFor,
} from './helpers.js';
import { type StubLlm, startStubLlm } from './stub-llm.js';

const MARKER = 'COMPUTER-SKILL-MARKER-1201';

let provider: StubLlm;
let server: RealServer;
const handles: MachineHandle[] = [];
const dirs: string[] = [];

async function boot(name: string, computerSkillRoots: string[]) {
  const home = makeTestTempDir(`computer-skills-${name}-`);
  dirs.push(home);
  const paths = statePaths(home);
  const hostIdentitySources: HostIdentitySources = {
    platform: 'linux',
    readFile: (path) => (path === '/etc/machine-id' ? `computer-skills-test-${name}` : null),
    run: () => null,
  };
  const hostKey = probeHostIdentity(home, hostIdentitySources)?.hostKey;
  const started = await api(server.url, 'POST', '/api/machine/enroll/start', {
    name,
    ...(hostKey !== undefined ? { hostKey } : {}),
  });
  expect(started.status).toBe(200);
  const confirmed = await api(server.url, 'POST', '/api/machine/enroll/confirm', {
    enrollId: (started.body as { enrollId: string }).enrollId,
  });
  expect(confirmed.status).toBe(200);
  const machine = (confirmed.body as { machine: MachineJson }).machine;
  saveMachineJson(paths, hostKey !== undefined ? { ...machine, hostKey } : machine);
  const emptySkillsDir = join(home, 'managed-skills');
  mkdirSync(emptySkillsDir, { recursive: true });
  const config = loadDaemonConfig(
    {
      home,
      serverUrl: server.url,
      teamId: server.teamId,
      name,
      skillsDir: emptySkillsDir,
    },
    {},
  );
  const handle = await runTestDaemon({
    config,
    paths,
    logger: createDaemonLogger({ logFile: paths.daemonLog }),
    idleSleepPrevention: false,
    proxyEnv: {},
    claimBackoffBaseMs: 50,
    heartbeatIntervalMs: 200,
    hostIdentitySources,
    claudeCodeAuthProbe: async () => ({ state: 'not-logged-in', provider: 'firstParty' }),
    presenceIntervalMs: 500,
    computerSkillRoots,
    computerSkillsIntervalMs: 200,
  });
  handles.push(handle);
  return { handle, paths };
}

beforeAll(async () => {
  provider = await startStubLlm([{ content: 'done' }]);
  server = await bootRealServer({ providerBaseUrl: provider.url, claimHoldMs: 100 });
}, 120_000);

afterAll(async () => {
  await Promise.allSettled(
    handles.map(async (h) => {
      await h.stop();
      await h.done;
    }),
  );
  await server?.close();
  await provider?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("a skill in one computer's shared folder shows in the one list and loads in a task on another computer", async () => {
  const sharedRoot = makeTestTempDir('computer-skills-shared-');
  dirs.push(sharedRoot);
  const skillDir = join(sharedRoot, 'deploy-notes');
  mkdirSync(skillDir, { recursive: true });
  const skillBody = `---\nname: deploy-notes\ndescription: Deploy notes kept on the first computer.\n---\n\n${MARKER}\n`;
  writeFileSync(join(skillDir, 'SKILL.md'), skillBody);

  const alpha = await boot('alpha', [sharedRoot]);
  const beta = await boot('beta', []);

  await waitFor(async () => {
    const list = await api(server.url, 'GET', `/api/skills?teamId=${server.teamId}`);
    const rows = list.body as { id: string; computerName?: string }[];
    return rows.some((r) => r.id === 'deploy-notes' && r.computerName === 'alpha');
  }, 30_000);
  expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toBe(skillBody);

  updateSessionPolicy(server, { skillsAllowlist: ['deploy-notes'] });
  const world = await seedWorld(server.url, server.teamId, {
    title: 'use the shared skill',
    spec: 'Use the deploy-notes skill: write the deploy notes for this release.',
  });
  const started = await api(server.url, 'POST', `/api/projects/${world.projectId}/builds`, {
    todoIds: [world.todoId],
    routeOverride: { machineId: beta.handle.machineId },
  });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  await waitFor(() => server.todoPhase(world.todoId) === 'done', 90_000);

  const flat = JSON.stringify(provider.requests[0]?.messages ?? []);
  expect(flat).toContain('<name>deploy-notes</name>');
  expect(alpha.handle.machineId).not.toBe(beta.handle.machineId);
}, 180_000);
