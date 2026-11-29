import { expect, test } from 'vitest';
import { turnErrorCopy } from '../src/api/mappers.js';
import { failureCardNotice, turnErrorDetail } from '../src/chief/turn-failure.js';
import { EN } from '../src/i18n/en.js';
import { type TFunc, translate } from '../src/i18n/translate.js';

const translateFor =
  (locale: 'zh' | 'en'): TFunc =>
  (source, vars) =>
    translate(locale, EN, source, vars);

test.each(['zh', 'en'] as const)('expanded unknown failure gives next steps in %s', (locale) => {
  const error = { message: 'an unexpected problem' };
  const detail = turnErrorDetail(error, translateFor(locale));
  expect(detail.lines.join(' ')).not.toMatch(/点击「详情」|open Details/i);
  expect(detail.lines.join(' ')).toMatch(locale === 'zh' ? /重试/ : /try again/i);
  expect(detail.raw).toBe(error.message);
});

test.each(['zh', 'en'] as const)(
  'the failure card carries those next steps into Details in %s',
  (locale) => {
    const error = { message: 'an unexpected problem' };
    const notice = failureCardNotice(error, translateFor(locale));
    expect(notice.detail.lines.join(' ')).not.toMatch(/点击「详情」|open Details/i);
    expect(notice.detail.lines.join(' ')).toMatch(locale === 'zh' ? /重试/ : /try again/i);
    expect(notice.detail.raw).toBe(error.message);
  },
);

test('a workspace-busy timeout names the conversation holding the workspace', () => {
  expect(
    turnErrorCopy(
      {
        message:
          '另一个对话仍在使用这个工作区，等了 60 秒也没结束。等它结束后再发一次这条消息。',
        failureCode: 'workspace_busy',
        waitMs: 60_000,
      },
      false,
    ),
  ).toMatchObject({
    kind: 'workspace-wait',
    title: '另一个对话占用了这个工作区',
    why: '这条消息等了 {seconds} 秒，工作区仍然被另一个对话占用。等它完成后重新发送这条消息即可。',
    vars: { seconds: '60' },
    actions: ['retry'],
  });
});

test('a disk-full runner failure is explained as a machine problem with a retry', () => {
  expect(
    turnErrorCopy(
      {
        message:
          'Runner error: ENOSPC: no space left on device, open \'/Users/runner/.cairn/outbox/step-example.json\'',
      },
      false,
    ),
  ).toMatchObject({
    kind: 'disk',
    title: '执行机磁盘已满',
    why: 'Cairn 无法写入本轮记录。请在这台执行机上腾出磁盘空间后重试。',
    actions: ['retry'],
  });
});

test('a non-runner disk-full failure uses source-neutral copy', () => {
  expect(
    turnErrorCopy(
      {
        message: 'Coordinator turn ended: model_error "ENOSPC: no space left on device"',
      },
      false,
    ),
  ).toMatchObject({
    kind: 'disk',
    title: '磁盘空间不足',
    why: '运行环境磁盘空间不足，无法继续写入。清理对应设备空间后再重试。',
    actions: ['retry'],
  });
});
