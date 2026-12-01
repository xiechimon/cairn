import {
  isChiefConversationId,
  type Locale,
  type NotificationRecord,
  notificationPlainText,
  notificationTitleText,
  renderServerNotice,
} from '@cairn/shared';

export function notificationHref(record: NotificationRecord): string {
  return isChiefConversationId(record.entityId)
    ? `/app?chief=${encodeURIComponent(record.entityId)}`
    : `/app?thread=${encodeURIComponent(record.entityId)}`;
}

export function notificationDisplayFor(
  record: NotificationRecord,
  locale: Locale,
): { title: string; body: string; href: string } {
  const title =
    record.type === 'chief_message'
      ? record.entityRef.title || record.agent.name || 'Coordinator'
      : notificationTitleText(locale, record.type, record.entityRef.title);
  const rendered = record.notice === null ? '' : renderServerNotice(locale, record.notice);
  const body =
    rendered !== '' ? rendered : notificationPlainText(record.snippet ?? record.entityRef.title);
  return {
    title,
    body:
      record.type === 'build_review' &&
      record.entityRef.title !== '' &&
      (record.notice !== null || (record.snippet ?? '') !== '')
        ? `${record.entityRef.title} · ${body}`
        : body,
    href: notificationHref(record),
  };
}
