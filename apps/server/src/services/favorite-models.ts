import type { TopModel } from '@cairn/shared';
import type { Db } from '../db/client.js';
import { HttpError } from '../lib/errors.js';
import { taskModelCandidates } from './providers.js';
import { appendTopModel } from './top-models.js';

export interface CatalogModel {
  provider: string;
  providerLabel: string;
  modelId: string;
  modelName: string;
}

function qualified(row: CatalogModel): string {
  return `${row.provider}/${row.modelId}`;
}

function label(row: CatalogModel): string {
  return row.modelName === row.modelId ? row.modelId : `${row.modelName}（${row.providerLabel}）`;
}

export function resolveCatalogModel(
  db: Db,
  teamId: string,
  query: { model: string; provider?: string | undefined },
): CatalogModel {
  const rows = taskModelCandidates({ db }, teamId);
  const exact = rows.filter((row) => qualified(row) === query.model);
  if (exact.length === 1) return exact[0] as CatalogModel;
  const scoped =
    query.provider === undefined ? rows : rows.filter((row) => row.provider === query.provider);
  const byId = scoped.filter((row) => row.modelId === query.model);
  const lowered = query.model.toLowerCase();
  const byName = scoped.filter((row) => row.modelName.toLowerCase() === lowered);
  const picked = byId.length === 0 ? byName : byId;
  const only = picked.length === 1 ? picked[0] : undefined;
  if (only !== undefined) return only;
  if (picked.length > 1) {
    const options = picked.map((row) => `${qualified(row)}（${row.providerLabel}）`).join('、');
    throw new HttpError(
      400,
      `model ${query.model} matches ${picked.length} models: ${options}. Pass provider with model, or use provider/modelId.`,
    );
  }
  const providerless =
    query.provider === undefined ? rows.filter((row) => row.modelId === query.model) : [];
  if (providerless.length > 1) {
    throw new HttpError(
      400,
      `model ${query.model} matches several providers: ${providerless.map(qualified).join('、')}. Pass provider with model, or use provider/modelId.`,
    );
  }
  throw new HttpError(
    400,
    `model ${query.model} is not an enabled model here. Read models for the exact provider/modelId, or ask the owner to enable that provider first.`,
  );
}

export function addFavoriteModel(
  db: Pick<Db, 'select' | 'insert'>,
  teamId: string,
  row: CatalogModel,
): { added: boolean; model: TopModel; label: string; count: number } {
  const appended = appendTopModel(db, teamId, {
    provider: row.provider,
    modelId: row.modelId,
    thinkingLevel: null,
  });
  return {
    added: appended.added,
    model: { provider: row.provider, modelId: row.modelId, thinkingLevel: null },
    label: label(row),
    count: appended.models.length,
  };
}
