import { classifyQuietNoop } from '@cairn/shared';

export interface StrictNoopOptions {
  isDirectUserTurn?: boolean;
}

/**
 * Exact trimmed `<noop/>` on background/automation turns suppresses user-facing
 * chat messages, IM delivery, Email replies, and WebPush notifications.
 * Direct user turns (`isDirectUserTurn: true`) never suppress `<noop/>`.
 */
export function isStrictNoop(
  text: string | null | undefined,
  options: StrictNoopOptions = {},
): boolean {
  if (typeof text !== 'string') return false;
  return classifyQuietNoop({
    text,
    isDirectUserTurn: options.isDirectUserTurn === true,
  }).suppress;
}
