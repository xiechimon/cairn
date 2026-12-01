import { appendSystemReminder, COORDINATOR_REMINDER_INTERJECTION } from '@cairn/shared';

export const REMINDER_INTERJECTION = COORDINATOR_REMINDER_INTERJECTION;

export function withInterjectionReminder(content: string): string {
  return appendSystemReminder(content, COORDINATOR_REMINDER_INTERJECTION);
}
