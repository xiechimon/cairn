import type { ImConnectionRecord } from '@cairn/shared';
import type { TFunc } from '../i18n/translate.js';

type SendFailureConnection = Pick<
  ImConnectionRecord,
  'lastSendError' | 'lastSendErrorReason' | 'platform'
>;

export function imSendErrorText(
  conn: SendFailureConnection,
  t: TFunc,
  platformLabel: string,
): string | null {
  if (conn.lastSendErrorReason === 'wechat-needs-inbound') {
    return t(
      '微信暂时发不出回复：请点「重连」；如果还是失败，请在微信里给 Cairn 发一条消息后再试。',
    );
  }
  if (conn.lastSendErrorReason === 'platform-refused') {
    return t('{platform} 拒绝了这条消息，连接正常时重试即可。', { platform: platformLabel });
  }
  return conn.lastSendError === null ? null : t('最近一次回复发送失败');
}
