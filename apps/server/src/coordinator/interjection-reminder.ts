export const REMINDER_INTERJECTION = [
  '<system_reminder>',
  'The user sent a new message while you are working. Read it and address it first at this step:',
  '1) If they cancel earlier work, stop pursuing it and confirm briefly.',
  '2) If they replace or redirect what you were doing, switch to the updated target immediately.',
  '3) If it is a side question or quick note while earlier work should finish, answer it briefly first (plain text or notify_user) and then continue the remaining work.',
  '</system_reminder>',
].join(' ');

export function withInterjectionReminder(content: string): string {
  return `${content}\n\n${REMINDER_INTERJECTION}`;
}
