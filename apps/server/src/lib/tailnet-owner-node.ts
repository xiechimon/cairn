export interface TailnetNodeFlags {
  tags: unknown;
  sharedIn: unknown;
}

export function isUntaggedUnsharedNode(flags: TailnetNodeFlags): boolean {
  if (flags.sharedIn === true) return false;
  if (flags.tags === undefined || flags.tags === null) return true;
  return Array.isArray(flags.tags) && flags.tags.length === 0;
}
