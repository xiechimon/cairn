import { integer, text } from 'drizzle-orm/sqlite-core';

export const epochMs = (name: string) => integer(name);
export const bool = (name: string) => integer(name, { mode: 'boolean' });
export const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();

export interface MessageFileSource {
  stepId: string;
  machineId: string | null;
  generation: number | null;
  workspace?: string;
}

export type CoordinatorTurn = { stepId: string; workKey: string };
