import type { ProviderModel } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  autoSelectedModelIds,
  mergeProbeModels,
} from '../src/resources/provider-probe.js';

const model = (id: string, extra: Partial<ProviderModel> = {}): ProviderModel => ({
  id,
  name: id,
  ...extra,
});

describe('autoSelectedModelIds', () => {
  test('keeps the preset picks that the upstream actually serves', () => {
    const catalog = [model('a'), model('b'), model('c')];
    expect(autoSelectedModelIds(catalog, ['c', 'missing', 'a'])).toEqual(['c', 'a']);
  });

  test('falls back to the newest of each family, capped for aggregators', () => {
    const family = (index: number) => `fam-${String.fromCharCode(97 + index)}`;
    const catalog = Array.from({ length: 20 }, (_, index) => model(`${family(index)}-1`)).concat(
      Array.from({ length: 20 }, (_, index) => model(`${family(index)}-2`)),
    );
    const picked = autoSelectedModelIds(catalog, []);
    expect(picked).toHaveLength(8);
    expect(picked.every((id) => id.endsWith('-2'))).toBe(true);
  });

  test('returns nothing for an empty upstream list', () => {
    expect(autoSelectedModelIds([], ['deepseek-v4-pro'])).toEqual([]);
  });
});

describe('mergeProbeModels', () => {
  test('upstream names win while the preset keeps cost and context metadata', () => {
    const known = [
      model('deepseek-v4-pro', {
        name: 'DeepSeek V4 Pro',
        contextWindow: 1_000_000,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      }),
    ];
    const merged = mergeProbeModels(
      [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro (served)' }, { id: 'new-model', name: 'New' }],
      known,
    );
    expect(merged).toEqual([
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro (served)',
        contextWindow: 1_000_000,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      },
      { id: 'new-model', name: 'New' },
    ]);
  });
});
