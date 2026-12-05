import { type ClaimedStep, COORDINATOR_REMINDER_UNSEEN_REPLY } from '@cairn/shared';

export interface UnseenReplyGuard {
  noteToolSucceeded(name: string): void;
  reminderFor(replyText: string): string | null;
}

export function unseenReplyGuard(
  claimed: Pick<ClaimedStep, 'chief'>,
  ownerJoined: () => boolean,
): UnseenReplyGuard {
  const armed = claimed.chief?.replyUnseen === true;
  let reached = false;
  let nudged = false;
  return {
    noteToolSucceeded(name) {
      if (name === 'notify_user' || name === 'ask_user') reached = true;
    },
    reminderFor(replyText) {
      if (!armed || reached || nudged || replyText.trim() === '' || ownerJoined()) return null;
      nudged = true;
      return COORDINATOR_REMINDER_UNSEEN_REPLY;
    },
  };
}
