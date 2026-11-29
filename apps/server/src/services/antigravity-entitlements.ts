import {
  type AntigravityProbedModel,
  type AntigravitySubscriptionModel,
  antigravitySubscriptionModelSchema,
  isInternalAntigravityModelId,
} from '@cairn/shared';

export function antigravityProbedCatalog(
  probed: readonly AntigravityProbedModel[],
  token: string,
): AntigravitySubscriptionModel[] {
  if (token === '') return [];
  const models = new Map<string, AntigravitySubscriptionModel>();
  for (const { id, name } of probed) {
    if (
      isInternalAntigravityModelId(id) ||
      models.has(id) ||
      id.includes(token) ||
      name.includes(token)
    ) {
      continue;
    }
    const validated = antigravitySubscriptionModelSchema.safeParse({ id, name });
    if (!validated.success) continue;
    models.set(id, validated.data);
  }
  return [...models.values()];
}
