import { type ComputerRecord, chiefIdFormat } from '@cairn/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { computer, machine } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { machineComputerScopeKey, privateComputerWhere } from './computer-access.js';
import { computerActivity } from './computer-activity.js';
import { computerMachineName } from './machine-computer.js';

export function ensureMachineComputers(db: Db, teamId: string): void {
  const existing = new Set(
    db
      .select({ scopeKey: computer.scopeKey })
      .from(computer)
      .where(and(eq(computer.teamId, teamId), eq(computer.kind, 'machine')))
      .all()
      .map((row) => row.scopeKey),
  );
  const missing = db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all()
    .filter(
      (row) =>
        row.capabilities?.computer === true && !existing.has(machineComputerScopeKey(row.id)),
    );
  const now = nowMs();
  for (const row of missing) {
    const scopeKey = machineComputerScopeKey(row.id);
    db.insert(computer)
      .values({
        id: newRecordId(),
        teamId,
        scopeKey,
        machineId: row.id,
        kind: 'machine',
        providerRef: computerMachineName(scopeKey),
        state: 'stopped',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
  }
}

export function ensureCoordinatorComputer(db: Db, teamId: string, userId: string): void {
  const scopeKey = `chief:${chiefIdFormat(userId, teamId)}`;
  if (db.select({ id: computer.id }).from(computer).where(eq(computer.scopeKey, scopeKey)).get())
    return;
  const host = db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)))
    .orderBy(desc(machine.lastSeenAt))
    .all()
    .filter((row) => row.capabilities?.computer === true)
    .sort(
      (a, b) =>
        Number(b.capabilities?.computerKind === 'host') -
        Number(a.capabilities?.computerKind === 'host'),
    )[0];
  if (host === undefined) return;
  const now = nowMs();
  db.insert(computer)
    .values({
      id: newRecordId(),
      teamId,
      scopeKey,
      machineId: host.id,
      providerRef: computerMachineName(scopeKey),
      state: 'stopped',
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
}

export function listComputers(db: Db, teamId: string, userId: string): ComputerRecord[] {
  return db
    .select({
      row: computer,
      machineName: machine.name,
      machineOnline: machine.online,
    })
    .from(computer)
    .innerJoin(machine, eq(machine.id, computer.machineId))
    .where(privateComputerWhere(teamId, userId))
    .orderBy(computer.createdAt, computer.id)
    .all()
    .map(({ row, machineName, machineOnline }) => ({
      id: row.id,
      kind: row.kind,
      scopeKey: row.scopeKey,
      state: row.state,
      controlHolder: row.controlHolder,
      handoffReason: row.handoffReason ?? null,
      machine: { id: row.machineId, name: machineName, online: machineOnline },
      activity: computerActivity(db, userId, row),
    }));
}
