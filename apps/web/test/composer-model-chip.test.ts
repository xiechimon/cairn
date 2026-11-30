import type { ConversationModel, TopModel } from '@cairn/shared';
import { expect, test } from 'vitest';
import {
  modelNameOf,
  modelPickRows,
  needsModelSource,
  pickedValue,
} from '../src/chief/composer-model-chip.js';
import { pickCount } from '../src/components/filter-picker.js';
import type { ModelOption } from '../src/fixtures/records.js';
import { EN } from '../src/i18n/en.js';
import { translate } from '../src/i18n/translate.js';

const t = (source: string, vars?: Record<string, string | number>) =>
  translate('zh', {}, source, vars);

const option = (provider: string, modelId: string, modelName: string): ModelOption => ({
  runtime: 'pi',
  provider,
  providerLabel: provider === 'relay-a' ? 'Relay A' : 'Relay B',
  modelId,
  modelName,
});

const OPTIONS = [
  option('relay-a', 'glm-5', 'GLM-5'),
  option('relay-a', 'kimi-k3', 'Kimi K3'),
  option('relay-b', 'glm-5', 'GLM-5'),
  option('relay-b', 'qwen-4', 'Qwen 4'),
];

const FAVORITES: TopModel[] = [{ provider: 'relay-b', modelId: 'qwen-4', thinkingLevel: null }];

const NOW = new Date(2026, 10, 30, 12, 0).getTime();

const model = (overrides: Partial<ConversationModel> = {}): ConversationModel => ({
  choice: null,
  next: { provider: 'relay-a', modelId: 'kimi-k3' },
  projectDefault: { provider: 'relay-a', modelId: 'kimi-k3' },
  fromNextTurn: false,
  out: null,
  ...overrides,
});

const rows = (m: ConversationModel) =>
  modelPickRows({ model: m, options: OPTIONS, favorites: FAVORITES, t, now: NOW });

test('the picker lists follow-default with the default model, then favourites, then providers', () => {
  const list = rows(model());
  expect(list.map((row) => [row.group, row.label, row.note ?? null])).toEqual([
    ['follow-default', '跟随项目默认', 'Kimi K3'],
    ['favorite', 'Qwen 4', 'Relay B'],
    ['pi/relay-a', 'GLM-5', null],
    ['pi/relay-a', 'Kimi K3', null],
    ['pi/relay-b', 'GLM-5', null],
    ['pi/relay-b', 'Qwen 4', null],
  ]);
  expect(list.find((row) => row.group === 'favorite')?.groupLabel).toBe('常用模型');
});

test('a provider out of quota greys every one of its models with the time it comes back', () => {
  const resumesAt = new Date(2026, 10, 30, 15, 0).getTime();
  const list = rows(
    model({
      out: { provider: 'relay-a', modelId: 'kimi-k3', wholeProvider: true, reason: 'quota', resumesAt },
    }),
  );
  const relayA = list.filter((row) => row.group === 'pi/relay-a');
  expect(relayA.map((row) => [row.disabled, row.note])).toEqual([
    [true, '额度用完 · 15:00 恢复'],
    [true, '额度用完 · 15:00 恢复'],
  ]);
  expect(list.filter((row) => row.group === 'pi/relay-b').every((row) => !row.disabled)).toBe(true);
});

test('a single rate-limited model greys only itself', () => {
  const list = rows(
    model({
      out: { provider: 'relay-b', modelId: 'qwen-4', wholeProvider: false, reason: 'rate_limit', resumesAt: null },
    }),
  );
  const disabled = list.filter((row) => row.disabled).map((row) => [row.group, row.label, row.note]);
  expect(disabled).toEqual([
    ['favorite', 'Qwen 4', '限流中'],
    ['pi/relay-b', 'Qwen 4', '限流中'],
  ]);
});

test('the chip names the provider only when two providers offer the same model name', () => {
  expect(modelNameOf({ provider: 'relay-a', modelId: 'kimi-k3' }, OPTIONS)).toBe('Kimi K3');
  expect(modelNameOf({ provider: 'relay-b', modelId: 'glm-5' }, OPTIONS)).toBe('GLM-5 · Relay B');
  expect(modelNameOf({ provider: 'gone', modelId: 'old-model' }, OPTIONS)).toBe('old-model');
});

test('the picked row is follow-default, the favourite copy, or the provider row', () => {
  expect(pickedValue(model(), OPTIONS, FAVORITES)).toBe('follow-default');
  expect(
    pickedValue(
      model({ choice: { provider: 'relay-b', modelId: 'qwen-4', thinkingLevel: null } }),
      OPTIONS,
      FAVORITES,
    ),
  ).toBe(`favorite:${JSON.stringify(['relay-b', 'qwen-4'])}`);
  expect(
    pickedValue(
      model({ choice: { provider: 'relay-a', modelId: 'glm-5', thinkingLevel: null } }),
      OPTIONS,
      FAVORITES,
    ),
  ).toBe(JSON.stringify(['relay-a', 'glm-5']));
});

test('a conversation whose stored model has no source left asks to connect one', () => {
  const stale = { noModel: false, model: model() };
  expect(needsModelSource(stale, [], true)).toBe(true);
  expect(needsModelSource(stale, [], false)).toBe(false);
  expect(needsModelSource(stale, OPTIONS, true)).toBe(false);
});

test('the picker counts each model once in a plural, not the follow-default or favourite rows', () => {
  const count = pickCount(rows(model()));
  expect(translate('en', EN, '{count} 个模型', { count })).toBe('4 models');
  expect(translate('en', EN, '{count} 个模型', { count: 1 })).toBe('1 model');
});
