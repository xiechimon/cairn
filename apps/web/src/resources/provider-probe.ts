import { MAX_DEFAULT_PICKS, newestPerFamily, type ProviderModel } from '@cairn/shared';

export function autoSelectedModelIds(
  catalog: readonly ProviderModel[],
  picks: readonly string[],
): string[] {
  const available = new Set(catalog.map((model) => model.id));
  const preferred = picks.filter((id) => available.has(id));
  if (preferred.length > 0) return preferred;
  const newest = newestPerFamily(catalog);
  const pool = newest.length > 0 ? newest : catalog.map((model) => model.id);
  return pool.slice(0, MAX_DEFAULT_PICKS);
}

export function mergeProbeModels(
  upstream: readonly { id: string; name: string }[],
  known: readonly ProviderModel[],
): ProviderModel[] {
  const knownById = new Map(known.map((model) => [model.id, model]));
  return upstream.map((served) => {
    const preset = knownById.get(served.id);
    return preset === undefined
      ? { id: served.id, name: served.name }
      : { ...preset, name: served.name };
  });
}
