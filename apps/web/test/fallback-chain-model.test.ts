import { describe, expect, test } from 'vitest';
import {
  fallbackChoices,
  fallbackKey,
  fallbackPatch,
  providerCount,
  reorderFallbacks,
} from '../src/components/settings/fallback-chain-model.js';
import type { ModelOption } from '../src/fixtures/records.js';

const option = (provider: string, modelId: string, extra: Partial<ModelOption> = {}): ModelOption => ({
  runtime: provider === 'claude-code' ? 'claude-code' : 'pi',
  provider,
  providerLabel: provider,
  modelId,
  modelName: modelId,
  ...extra,
});

describe('fallback chain model helpers', () => {
  test('the saved body keeps the order the user sees', () => {
    expect(
      fallbackPatch([
        { provider: 'relay-c', modelId: 'model-c' },
        { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: 'high' },
        { provider: 'relay-b', modelId: 'model-b' },
      ]),
    ).toEqual([
      { provider: 'relay-c', modelId: 'model-c' },
      { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: 'high' },
      { provider: 'relay-b', modelId: 'model-b' },
    ]);
  });

  test('reordering follows the keys the list reports and drops unknown ones', () => {
    const chain = [
      { provider: 'relay-a', modelId: 'model-a' },
      { provider: 'relay-b', modelId: 'model-b' },
      { provider: 'relay-c', modelId: 'model-c' },
    ];
    const keys = [fallbackKey(chain[2]!), fallbackKey(chain[0]!), 'gone/model'];
    expect(reorderFallbacks(chain, keys)).toEqual([chain[2], chain[0]]);
  });

  test('a fallback cannot repeat the primary model or another fallback', () => {
    const models = [
      option('relay-a', 'model-a'),
      option('relay-b', 'model-b'),
      option('relay-c', 'model-c'),
      option('relay-c', 'model-dead', { liveness: 'dead' }),
      option('relay-c', 'model-old', {
        updateRequired: { runtime: 'pi', current: '1', required: '2' },
      }),
    ];
    const chain = [
      { provider: 'relay-b', modelId: 'model-b' },
      { provider: 'relay-c', modelId: 'model-c' },
    ];
    expect(fallbackChoices(models, chain, { provider: 'relay-a', modelId: 'model-a' })).toEqual(
      [],
    );
  });

  test('one provider hides the editor, two usable providers show it', () => {
    expect(providerCount([option('relay-a', 'm1'), option('relay-a', 'm2')])).toBe(1);
    expect(
      providerCount([
        option('relay-a', 'm1'),
        option('relay-a', 'm2', { liveness: 'dead' }),
        option('relay-b', 'm3'),
      ]),
    ).toBe(2);
  });
});
