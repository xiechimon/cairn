import type { ThinkingLevel } from '@cairn/shared';
import type { ModelOption } from '../../fixtures/records.js';

export interface FallbackModel {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
}

export function fallbackKey(model: Pick<FallbackModel, 'provider' | 'modelId'>): string {
  return `${model.provider}/${model.modelId}`;
}

export function fallbackPatch(
  models: readonly FallbackModel[],
): Array<{ provider: string; modelId: string; thinkingLevel?: ThinkingLevel }> {
  return models.map((model) => ({
    provider: model.provider,
    modelId: model.modelId,
    ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
  }));
}

export function reorderFallbacks(
  models: readonly FallbackModel[],
  keys: readonly string[],
): FallbackModel[] {
  const byKey = new Map(models.map((model) => [fallbackKey(model), model]));
  return keys.flatMap((key) => {
    const model = byKey.get(key);
    return model === undefined ? [] : [model];
  });
}

export function usableOptions(options: readonly ModelOption[]): ModelOption[] {
  return options.filter(
    (option) => option.liveness !== 'dead' && option.updateRequired === undefined,
  );
}

export function providerCount(options: readonly ModelOption[]): number {
  return new Set(usableOptions(options).map((option) => option.provider)).size;
}

export function fallbackChoices(
  options: readonly ModelOption[],
  models: readonly FallbackModel[],
  primary: Pick<FallbackModel, 'provider' | 'modelId'> | null,
): ModelOption[] {
  const used = new Set(models.map(fallbackKey));
  if (primary !== null) used.add(fallbackKey(primary));
  return usableOptions(options).filter((option) => !used.has(fallbackKey(option)));
}
