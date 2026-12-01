import type { MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread as chiefThreadTable, machine as machineTable } from '../src/db/schema.js';
import { validateHostShellEscalationApproval } from '../src/services/host-shell-escalation.js';
import type { MachineDeps } from '../src/services/machine-deps.js';
import {
  ownComputerOffered,
  ownComputerTarget,
  teamOffersOwnComputer,
} from '../src/services/own-computer.js';
import { bootServer, type TestServer } from './helpers.js';

const THREAD = 'chief-own-mac-thread';

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

interface MachineSeed {
  id: string;
  kind: 'local' | 'remote';
  ownComputerShell?: boolean;
  ownComputer?: boolean;
  apiKeyId?: string | null;
  retiredAt?: number | null;
  lastSeenAt?: number | null;
  connected?: boolean;
}

function boot(seeds: MachineSeed[]) {
  const s = bootServer();
  server = s;
  const unsubscribes: (() => void)[] = [];
  for (const seed of seeds) {
    s.db
      .insert(machineTable)
      .values({
        id: seed.id,
        teamId: s.team.id,
        name: seed.id,
        kind: seed.kind,
        online: seed.connected !== false,
        lastSeenAt: seed.lastSeenAt ?? 1,
        apiKeyId: seed.apiKeyId ?? null,
        retiredAt: seed.retiredAt ?? null,
        capabilities: {
          mcpServers: [],
          skills: [],
          ...(seed.ownComputerShell === true ? { ownComputerShell: true as const } : {}),
          ...(seed.ownComputer === true ? { ownComputer: true as const } : {}),
        },
      })
      .run();
    if (seed.connected !== false)
      unsubscribes.push(
        s.machineHub.subscribeMachine(s.team.id, seed.id, (_ev: MachineStreamEvent) => {}),
      );
  }
  const deps: MachineDeps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
  const thread = {
    id: THREAD,
    chiefId: `chief-${s.svc.user.id}-${s.team.id}`,
    userId: s.svc.user.id,
    teamId: s.team.id,
  };
  s.db
    .insert(chiefThreadTable)
    .values({
      ...thread,
      title: 'own mac',
      createdAt: 1,
      updatedAt: 1,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: 1,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: null,
    })
    .run();
  return {
    s,
    deps,
    thread,
    disconnect: () => {
      for (const off of unsubscribes) off();
    },
  };
}

function shellTarget(deps: MachineDeps, thread: { id: string; userId: string; teamId: string }) {
  const row = deps.db
    .select()
    .from(chiefThreadTable)
    .where(eq(chiefThreadTable.id, thread.id))
    .get()!;
  return ownComputerTarget(deps, row, 'user_computer_shell');
}

describe('a Mac the owner enrolled is a candidate, not only the server host', () => {
  test('a remote enrolled Mac that reports the shell capability is used when the server host has none', () => {
    const { s, deps, thread } = boot([
      { id: 'mini-host', kind: 'local' },
      { id: 'owners-laptop', kind: 'remote', ownComputerShell: true },
    ]);
    expect(teamOffersOwnComputer(s.db, s.team.id)).toBe(true);
    expect(ownComputerOffered(s.db, THREAD)).toBe(true);
    expect(shellTarget(deps, thread)).toEqual({ kind: 'ready', machineId: 'owners-laptop' });
  });

  test('the server host has no standing over an enrolled Mac: the one seen most recently wins', () => {
    const { deps, thread } = boot([
      { id: 'mini-host', kind: 'local', ownComputerShell: true, lastSeenAt: 1 },
      { id: 'owners-laptop', kind: 'remote', ownComputerShell: true, lastSeenAt: 9_000 },
    ]);
    expect(shellTarget(deps, thread)).toEqual({ kind: 'ready', machineId: 'owners-laptop' });
  });

  test('with two enrolled Macs the one seen most recently is used', () => {
    const { deps, thread } = boot([
      { id: 'mini-host', kind: 'local' },
      { id: 'laptop-a', kind: 'remote', ownComputerShell: true, lastSeenAt: 1_000 },
      { id: 'laptop-b', kind: 'remote', ownComputerShell: true, lastSeenAt: 5_000 },
    ]);
    expect(shellTarget(deps, thread)).toEqual({ kind: 'ready', machineId: 'laptop-b' });
  });

  test('retired, api-key and disconnected machines are not candidates', () => {
    const retired = boot([
      { id: 'retired-mac', kind: 'remote', ownComputerShell: true, retiredAt: 5 },
    ]);
    expect(teamOffersOwnComputer(retired.s.db, retired.s.team.id)).toBe(false);
    expect(shellTarget(retired.deps, retired.thread)).toMatchObject({ kind: 'refused' });

    const apiKey = boot([
      { id: 'agent-mac', kind: 'remote', ownComputerShell: true, apiKeyId: 'key-1' },
    ]);
    expect(shellTarget(apiKey.deps, apiKey.thread)).toMatchObject({ kind: 'refused' });

    const offline = boot([
      { id: 'sleeping-mac', kind: 'remote', ownComputerShell: true, connected: false },
    ]);
    expect(offline.s.machineHub.isConnected('sleeping-mac')).toBe(false);
    expect(shellTarget(offline.deps, offline.thread)).toMatchObject({ kind: 'refused' });
  });

  test('screen tools need their own capability, and both come from an enrolled remote Mac', () => {
    const { deps, thread } = boot([
      { id: 'mini-host', kind: 'local' },
      { id: 'owners-laptop', kind: 'remote', ownComputerShell: true },
    ]);
    expect(shellTarget(deps, thread)).toMatchObject({ kind: 'ready' });
    const screen = ownComputerTarget(
      deps,
      deps.db.select().from(chiefThreadTable).where(eq(chiefThreadTable.id, THREAD)).get()!,
      'user_computer_observe',
    );
    expect(screen).toMatchObject({ kind: 'refused' });
  });

  test('an approval card raised on an enrolled remote Mac still executes there', () => {
    const { s, deps, thread } = boot([
      { id: 'mini-host', kind: 'local' },
      { id: 'owners-laptop', kind: 'remote', ownComputerShell: true },
    ]);
    const binding = validateHostShellEscalationApproval(s.db, s.team.id, {
      machineId: 'owners-laptop',
      command: 'qlmanage -t /tmp/a.pdf',
    });
    expect(binding.machineId).toBe('owners-laptop');
    expect(shellTarget(deps, thread)).toEqual({ kind: 'ready', machineId: 'owners-laptop' });
  });
});
