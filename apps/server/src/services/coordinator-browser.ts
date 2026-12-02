import { COMPUTER_BROWSER_TOOLS } from '@cairn/shared';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { computerCall, machine, step } from '../db/schema.js';
import { browserScopeFor, type ComputerThread, computerThreadOf } from './computer-thread.js';
import { isOwner } from './instance-owner.js';

type MachineRow = typeof machine.$inferSelect;

export interface BrowserOffer {
  takeover: boolean;
  agentBrowser: boolean;
}

export interface BrowserAudience {
  teamId: string;
  userId: string;
}

export function teamMachines(db: Pick<Db, 'select'>, teamId: string): MachineRow[] {
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(desc(machine.lastSeenAt))
    .all();
}

export type StoredBrowserDriver = 'agentBrowser' | 'unknown';

export function storedBrowserDriver(params: Record<string, unknown>): StoredBrowserDriver {
  return params.browserDriver === 'agentBrowser' ? 'agentBrowser' : 'unknown';
}

export interface BrowserProducer {
  machineId: string;
  agentBrowser: boolean;
}

export function lastBrowserProducer(
  db: Pick<Db, 'select'>,
  thread: ComputerThread,
): BrowserProducer | undefined {
  const rows = db
    .select({
      machineId: computerCall.machineId,
      errorDelivery: computerCall.errorDelivery,
      computerId: computerCall.computerId,
      params: computerCall.params,
      kind: step.kind,
      buildId: step.buildId,
    })
    .from(computerCall)
    .innerJoin(step, eq(step.id, computerCall.stepId))
    .where(
      and(
        eq(computerCall.teamId, thread.teamId),
        or(eq(computerCall.state, 'done'), eq(computerCall.errorDelivery, 'unknown')),
        inArray(computerCall.tool, [...COMPUTER_BROWSER_TOOLS]),
      ),
    )
    .orderBy(desc(sql`"computer_call"."rowid"`))
    .limit(100)
    .all();
  const wanted = browserScopeFor(thread);
  for (const row of rows) {
    const producedIn = computerThreadOf(db, { kind: row.kind, buildId: row.buildId });
    if (producedIn === null || browserScopeFor(producedIn) !== wanted) continue;
    const driver = storedBrowserDriver(row.params);
    return {
      machineId: row.machineId,
      agentBrowser: driver === 'agentBrowser',
    };
  }
  return undefined;
}

function lastAgentBrowserMachine(
  db: Pick<Db, 'select'>,
  thread: ComputerThread | undefined,
): string | undefined {
  if (thread === undefined) return undefined;
  const producer = lastBrowserProducer(db, thread);
  return producer?.agentBrowser === true ? producer.machineId : undefined;
}

export function agentBrowserCandidates(
  db: Db,
  audience: BrowserAudience,
  thread?: ComputerThread,
): MachineRow[] {
  const ownerThread = isOwner(db, audience.userId);
  const able = teamMachines(db, audience.teamId).filter((row) => {
    const drives = row.capabilities?.agentBrowser === true;
    return ownerThread && drives;
  });
  const remembered = lastAgentBrowserMachine(db, thread);
  const rank = (row: MachineRow) => (row.online ? 0 : 2) + (row.id === remembered ? 0 : 1);
  return able.sort((a, b) => rank(a) - rank(b));
}

export function browserOfferFor(db: Db, audience: BrowserAudience): BrowserOffer {
  const fleet = teamMachines(db, audience.teamId);
  const candidates = agentBrowserCandidates(db, audience);
  return {
    agentBrowser: candidates.length > 0,
    takeover:
      fleet.some((row) => row.capabilities?.screenHandoff === true) ||
      candidates.some((row) => row.capabilities?.agentBrowserStream === true),
  };
}
