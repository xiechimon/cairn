import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  provider as providerTable,
  todo as todoTable,
  tokenUsage,
} from '../src/db/schema.js';
import { backfillTokenUsageCost } from '../src/services/token-usage-cost.js';
import { bootServer, postProject, type TestServer } from './helpers.js';

const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const FREE_RATES = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const TOKENS = { input: 1000, output: 2000, cacheRead: 4000, cacheWrite: 8000 };
const PRICED_MODEL = 'stub-gw/org/stub-model';
const FREE_MODEL = 'stub-gw/free-model';
const UNKNOWN_MODEL = 'stub-gw/org/unknown-model';

async function world() {
  const s = bootServer();
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-cost',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [
        { id: 'org/stub-model', name: 'Stub', cost: RATES },
        { id: 'free-model', name: 'Free', cost: FREE_RATES },
      ],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  const projectId = await postProject(s.app);
  return { s, projectId };
}

function seedTodo(s: TestServer, projectId: string, title: string): string {
  const id = `todo-${title.replace(/\s+/g, '-').toLowerCase()}-${Date.now()}`;
  s.db
    .insert(todoTable)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title,
      spec: '',
      phase: 'todo',
      phaseAt: Date.now(),
      seqNum: 1,
    })
    .run();
  return id;
}

function usageRow(s: TestServer, model: string) {
  return s.db.select().from(tokenUsage).where(eq(tokenUsage.model, model)).get();
}

function expectRates(
  row: {
    costInput: number | null;
    costOutput: number | null;
    costCacheRead: number | null;
    costCacheWrite: number | null;
    costTotal: number | null;
  },
  factor: number,
) {
  expect(row.costInput).toBeCloseTo(0.003 * factor, 9);
  expect(row.costOutput).toBeCloseTo(0.03 * factor, 9);
  expect(row.costCacheRead).toBeCloseTo(0.0012 * factor, 9);
  expect(row.costCacheWrite).toBeCloseTo(0.03 * factor, 9);
  expect(row.costTotal).toBeCloseTo(0.0642 * factor, 9);
}

function expectUnknown(row: {
  costInput: number | null;
  costOutput: number | null;
  costCacheRead: number | null;
  costCacheWrite: number | null;
  costTotal: number | null;
}) {
  expect(row.costInput).toBeNull();
  expect(row.costOutput).toBeNull();
  expect(row.costCacheRead).toBeNull();
  expect(row.costCacheWrite).toBeNull();
  expect(row.costTotal).toBeNull();
}

describe('token usage cost backfill', () => {
  test('backfill fills missing costs once and preserves recorded zero and partial costs', async () => {
    const w = await world();
    try {
      const todoId = seedTodo(w.s, w.projectId, 'Missing costs');
      w.s.db
        .insert(buildTable)
        .values({
          id: 'build-missing',
          todoId,
          withPlan: false,
          triggerSource: 'user',
          createdAt: Date.now(),
        })
        .run();
      w.s.db
        .insert(tokenUsage)
        .values([
          { buildId: 'build-missing', model: PRICED_MODEL, ...TOKENS },
          { buildId: 'build-missing', model: UNKNOWN_MODEL, ...TOKENS },
          { buildId: 'build-missing', model: FREE_MODEL, ...TOKENS },
          {
            buildId: 'build-missing',
            model: 'stub-gw/recorded-zero',
            ...TOKENS,
            costInput: 0,
            costOutput: 0,
            costCacheRead: 0,
            costCacheWrite: 0,
            costTotal: 0,
          },
          {
            buildId: 'build-missing',
            model: 'stub-gw/partial',
            ...TOKENS,
            costInput: 0.01,
          },
        ])
        .run();
      const preserved = w.s.db
        .select()
        .from(tokenUsage)
        .all()
        .filter((row) => row.model.endsWith('/recorded-zero') || row.model.endsWith('/partial'));
      backfillTokenUsageCost(w.s.db);
      expectRates(usageRow(w.s, PRICED_MODEL)!, 1);
      expectUnknown(usageRow(w.s, UNKNOWN_MODEL)!);
      expect(usageRow(w.s, FREE_MODEL)?.costTotal).toBe(0);
      w.s.db
        .update(providerTable)
        .set({
          models: [
            { id: 'org/stub-model', name: 'Stub', cost: FREE_RATES },
            { id: 'free-model', name: 'Free', cost: RATES },
            { id: 'org/unknown-model', name: 'Now priced', cost: RATES },
            { id: 'recorded-zero', name: 'Recorded zero', cost: RATES },
            { id: 'partial', name: 'Partial', cost: RATES },
          ],
        })
        .where(eq(providerTable.id, 'prov-cost'))
        .run();
      backfillTokenUsageCost(w.s.db);
      expectRates(usageRow(w.s, PRICED_MODEL)!, 1);
      expectRates(usageRow(w.s, UNKNOWN_MODEL)!, 1);
      expect(usageRow(w.s, FREE_MODEL)?.costTotal).toBe(0);
      for (const row of preserved) expect(usageRow(w.s, row.model)).toEqual(row);
      const after = w.s.db.select().from(tokenUsage).all();
      backfillTokenUsageCost(w.s.db);
      expect(w.s.db.select().from(tokenUsage).all()).toEqual(after);
    } finally {
      w.s.dispose();
    }
  });
});
