import { integer, text } from 'drizzle-orm/sqlite-core';

export const epochMs = (name: string) => integer(name);
export const bool = (name: string) => integer(name, { mode: 'boolean' });
export const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();

/**
 * Server-stamped provenance of an assistant row: the step that produced it, the runner that holds
 * its workspace and that runner's opaque workspace instance token. Private; never projected to the
 * browser. A row without `workspace` or `machineId` grants no file access.
 */
export interface MessageFileSource {
  stepId: string;
  machineId: string | null;
  generation: number | null;
  workspace?: string;
}

export type CoordinatorTurn = { stepId: string; workKey: string };
