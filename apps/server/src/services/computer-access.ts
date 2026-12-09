import { chiefIdFormat, isChiefConversationId } from '@cairn/shared';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  chief,
  chiefThread,
  computer,
  type computerCall,
  coordinatorInput,
  user,
} from '../db/schema.js';

export type ComputerRow = typeof computer.$inferSelect;

export function machineComputerScopeKey(machineId: string): string {
  return `machine:${machineId}`;
}

export function privateComputerWhere(teamId: string, userId: string): SQL {
  const chiefId = chiefIdFormat(userId, teamId);
  return sql`${computer.scope} = 'private'
    and ${computer.teamId} = ${teamId}
    and (${inArray(computer.scopeKey, [`chief:${chiefId}`, `browser:${chiefId}`])}
      or (${computer.kind} = 'machine' and ${computer.scopeKey} like 'machine:%'))`;
}

export function ownedPrivateComputer(
  db: Db,
  teamId: string,
  userId: string,
  computerId: string,
): ComputerRow | undefined {
  return db
    .select()
    .from(computer)
    .where(and(eq(computer.id, computerId), privateComputerWhere(teamId, userId)))
    .get();
}

export function computerCallOwnerUserId(
  db: Db,
  call: typeof computerCall.$inferSelect,
): string | undefined {
  // In-server Coordinator turns are durable in `coordinator_input`; their
  // `stepId` is the identity carried by computer calls. Resolve exactly one
  // canonical owner and keep every mismatch fail-closed.
  const input = db
    .select({ threadId: coordinatorInput.threadId })
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, call.stepId), eq(coordinatorInput.kind, 'initial')))
    .orderBy(desc(coordinatorInput.createdAt), desc(coordinatorInput.id))
    .limit(2)
    .all();
  if (input.length !== 1) return undefined;
  const threadId = input[0]?.threadId;
  if (threadId === undefined || !isChiefConversationId(threadId)) return undefined;
  const owner = db
    .select({
      userId: chief.userId,
      chiefId: chief.id,
      chiefTeamId: chief.teamId,
      threadUserId: chiefThread.userId,
      threadTeamId: chiefThread.teamId,
    })
    .from(chiefThread)
    .innerJoin(chief, eq(chief.id, chiefThread.chiefId))
    .innerJoin(user, eq(user.id, chief.userId))
    .where(eq(chiefThread.id, threadId))
    .get();
  if (
    owner === undefined ||
    owner.chiefTeamId !== call.teamId ||
    owner.threadTeamId !== call.teamId ||
    owner.threadUserId !== owner.userId ||
    owner.chiefId !== chiefIdFormat(owner.userId, call.teamId)
  ) {
    return undefined;
  }
  const hostTool = call.tool.startsWith('user_computer_');
  if (call.computerId === null) return hostTool ? owner.userId : undefined;
  if (hostTool) return undefined;
  const target = ownedPrivateComputer(db, call.teamId, owner.userId, call.computerId);
  return target?.machineId === call.machineId ? owner.userId : undefined;
}
