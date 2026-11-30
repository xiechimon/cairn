import { CHIEF_REMOTE_TOOLS } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { actionProposal, chiefMessage, todo as todoTable } from '../src/db/schema.js';
import { createProvider } from '../src/services/providers.js';
import { readTopModels, writeTopModels } from '../src/services/top-models.js';
import { H, registerChiefHarness, relay } from './chief-harness.js';
import { insertMachine } from './helpers.js';

registerChiefHarness();

function frequentModels() {
  return (readTopModels(H.s.db, H.teamId).models ?? []).map(
    (model) => `${model.provider}/${model.modelId}`,
  );
}

function frequent(...models: { provider: string; modelId: string }[]) {
  writeTopModels(
    H.s.db,
    H.teamId,
    models.map((model) => ({ ...model, thinkingLevel: null })),
  );
}

function provider(providerId: string, ...models: { id: string; name: string }[]) {
  createProvider(
    { db: H.s.db, box: H.s.secretBox },
    {
      teamId: H.teamId,
      createdBy: H.userId,
      body: {
        providerId,
        label: providerId,
        baseUrl: `http://127.0.0.1:9/${providerId}`,
        api: 'openai-completions',
        models,
      },
    },
  );
}

function enableRelayAuto() {
  insertMachine(H.s, {
    name: 'mac-mini',
    capabilities: { mcpServers: [], skills: [], executor: 'host' },
  });
  provider('relay', { id: 'auto', name: 'Auto' });
  frequent({ provider: 'devin', modelId: 'swe-2-1' });
}

describe('the Coordinator adds a model to 常用模型', () => {
  test('a named model is added at once, with no approval card and no proposal', async () => {
    enableRelayAuto();
    const out = (await relay('settings', {
      operation: 'addFavoriteModel',
      model: 'relay/auto',
    })) as { added: boolean; provider: string; modelId: string; note: string };
    expect(out).toMatchObject({ added: true, provider: 'relay', modelId: 'auto' });
    expect(out.note).toContain('已把');
    expect(frequentModels()).toEqual(expect.arrayContaining(['relay/auto']));
    expect(H.s.db.select().from(actionProposal).all()).toEqual([]);
    const cards = H.s.db
      .select()
      .from(chiefMessage)
      .all()
      .filter((row) => String(row.content).includes('approval-'));
    expect(cards).toEqual([]);
  });

  test('a model already on the list is a no-op and is reported without a second addition', async () => {
    enableRelayAuto();
    await relay('settings', { operation: 'addFavoriteModel', model: 'relay/auto' });
    const out = (await relay('settings', {
      operation: 'addFavoriteModel',
      model: 'relay/auto',
    })) as { added: boolean; note: string };
    expect(out.added).toBe(false);
    expect(out.note).toContain('已经在常用模型里');
    expect(frequentModels().filter((row) => row === 'relay/auto')).toHaveLength(1);
  });

  test('an unknown model returns one error and changes nothing', async () => {
    enableRelayAuto();
    const before = frequentModels();
    await expect(
      relay('settings', { operation: 'addFavoriteModel', model: 'relay/missing-model' }),
    ).rejects.toThrow(/not an enabled model/);
    expect(frequentModels()).toEqual(before);
    expect(H.s.db.select().from(todoTable).all()).toEqual([]);
  });

  test('the settings tool takes a model name only', () => {
    const def = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'settings')!;
    const names = Object.keys(
      (def.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    expect(names.sort()).toEqual(['model', 'operation', 'provider']);
    expect(def.description).toContain('no approval card');
  });
});
