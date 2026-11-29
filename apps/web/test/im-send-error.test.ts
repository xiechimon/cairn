import { expect, test } from 'vitest';
import { translate } from '../src/i18n/translate.js';
import { imSendErrorText } from '../src/routes/im-send-error.js';

const zh = (source: string, vars?: Record<string, string | number>) =>
  translate('zh', {}, source, vars);
const enDict = {
  '微信暂时发不出回复：请点「重连」；如果还是失败，请在微信里给 Cairn 发一条消息后再试。':
    'WeChat cannot send a reply right now.',
};
const en = (source: string, vars?: Record<string, string | number>) =>
  translate('en', enDict, source, vars);

test('a WeChat sentence names the reconnect action and the fallback in plain words', () => {
  const text = imSendErrorText(
    {
      platform: 'wechat',
      lastSendError: 'WeChat could not prepare the reply (prepare failed)',
      lastSendErrorReason: 'wechat-needs-inbound',
    },
    zh,
    '微信',
  );
  expect(text).toBe(
    '微信暂时发不出回复：请点「重连」；如果还是失败，请在微信里给 Cairn 发一条消息后再试。',
  );
});

test('another platform refusal names the platform', () => {
  const text = imSendErrorText(
    {
      platform: 'telegram',
      lastSendError: 'Telegram answered 403',
      lastSendErrorReason: 'platform-refused',
    },
    zh,
    'Telegram',
  );
  expect(text).toBe('Telegram 拒绝了这条消息，连接正常时重试即可。');
});

test('a raw failure without a classified reason keeps the generic sentence', () => {
  expect(
    imSendErrorText(
      { platform: 'slack', lastSendError: 'upstream timeout', lastSendErrorReason: null },
      zh,
      'Slack',
    ),
  ).toBe('最近一次回复发送失败');
  expect(
    imSendErrorText(
      { platform: 'slack', lastSendError: null, lastSendErrorReason: null },
      zh,
      'Slack',
    ),
  ).toBeNull();
});

test('the English UI translates the WeChat sentence instead of showing Chinese', () => {
  const text = imSendErrorText(
    {
      platform: 'wechat',
      lastSendError: 'WeChat could not prepare the reply (prepare failed)',
      lastSendErrorReason: 'wechat-needs-inbound',
    },
    en,
    'WeChat',
  );
  expect(text).toBe('WeChat cannot send a reply right now.');
});
