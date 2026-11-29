import type {
  DesktopLocalProvider,
  DesktopProviderImportInput,
  DesktopProviderImportResult,
} from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const MODELS = [
  { id: 'glm-5.3', name: 'GLM-5.3' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
];

const record = (providerId: string, label: string, fingerprint: string) => ({
  id: `p-${providerId}`,
  providerId,
  label,
  kind: 'custom',
  baseUrl: 'https://models.example.test/v1',
  api: 'openai-completions',
  authHeader: false,
  compat: {},
  models: MODELS,
  configurationFingerprint: fingerprint,
  createdBy: 'fixture-owner',
  createdAt: 1,
  updatedAt: 1,
});

interface World {
  found: DesktopLocalProvider[];
  imports: string[][];
  providers: ReturnType<typeof record>[];
  tests: string[];
  failedKey: boolean;
  gate: Promise<void> | null;
  open: (() => void) | null;
}

const FOUND: DesktopLocalProvider[] = [
  {
    providerId: 'opencode-go',
    label: 'OpenCode Go',
    state: 'ready',
    source: 'opencode',
  },
  {
    providerId: 'deepseek',
    label: 'DeepSeek',
    state: 'ready',
    source: 'opencode',
  },
  {
    providerId: 'anthropic-ultra',
    label: 'anthropic-ultra',
    state: 'key-only',
    source: 'pi',
  },
  {
    providerId: 'acme',
    label: 'acme',
    state: 'key-only',
    source: 'pi',
  },
];

function world(overrides: Partial<World> = {}): World {
  return {
    found: FOUND,
    imports: [],
    providers: [],
    tests: [],
    failedKey: false,
    gate: null,
    open: null,
    ...overrides,
  };
}

async function open(page: Page, state: World) {
  await page.exposeFunction(
    'importProvidersOnDesktop',
    async ({ teamId, providerIds }: DesktopProviderImportInput): Promise<DesktopProviderImportResult[]> => {
      expect(teamId).toBe('t1');
      state.imports.push(providerIds);
      if (state.gate !== null) await state.gate;
      return providerIds.map((providerId) => {
        if (providerId === 'acme') return { providerId, status: 'unsupported' };
        const existing = state.providers.find((row) => row.providerId === providerId);
        if (existing !== undefined) {
          existing.configurationFingerprint = `${providerId}-updated-fp`;
          state.failedKey = providerId === 'anthropic-ultra';
          return { providerId, status: 'saved', id: existing.id, action: 'updated' };
        }
        const label = state.found.find((row) => row.providerId === providerId)?.label ?? providerId;
        const created = record(providerId, label, `${providerId}-fp`);
        state.providers.push(created);
        return { providerId, status: 'saved', id: created.id, action: 'created' };
      });
    },
  );
  await page.addInitScript((rows) => {
    const desktop = window as Window & {
      importProvidersOnDesktop: (
        input: DesktopProviderImportInput,
      ) => Promise<DesktopProviderImportResult[]>;
    };
    Object.assign(window, {
      cairnDesktop: {
        localProviders: {
          scan: async () => rows,
          import: desktop.importProvidersOnDesktop,
        },
      },
    });
  }, state.found);
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    if (path === '/api/teams/t1/claude-subscriptions') return json([]);
    if (path === '/api/teams/t1/devin-subscriptions') return json([]);
    if (path === '/api/teams/t1/antigravity-subscriptions') return json([]);
    if (path === '/api/teams/t1/doubao-subscriptions') return json({ subscriptions: [] });
    if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
    if (path === '/api/teams/t1/model-routing') return json({ edges: [], connections: [], quota: [] });
    if (path === '/api/teams/t1/providers') {
      return json({ presets: [], providers: state.providers, canTestConnection: true });
    }
    const tested = /^\/api\/teams\/t1\/providers\/([\w-]+)\/test$/.exec(path);
    if (tested?.[1] !== undefined && route.request().method() === 'POST') {
      const { model } = (route.request().postDataJSON() ?? {}) as { model?: string };
      state.tests.push(`${tested[1]}/${model ?? ''}`);
      const row = state.providers.find((entry) => entry.id === tested[1]);
      const failed = state.failedKey && row?.providerId === 'anthropic-ultra';
      return json({
        configurationFingerprint: row?.configurationFingerprint,
        status: failed ? 'failed' : 'ok',
        failure: failed ? 'auth' : null,
        reason: null,
        detail: null,
        httpStatus: failed ? 401 : 200,
        latencyMs: 120,
      });
    }
    return undefined;
  });
  await page.goto('/app/resources/providers');
}

test('found providers show their source and one click imports and tests each', async ({ page }) => {
  const state = world();
  await open(page, state);
  const card = page.getByTestId('local-provider-found');
  await expect(card).toContainText('在这台 Mac 上找到 4 个服务商');
  await expect(card.getByTestId('local-provider-row-opencode-go')).toContainText('来自 OpenCode');
  await expect(card.getByTestId('local-provider-row-anthropic-ultra')).toContainText('来自 Pi');

  await card.getByTestId('local-provider-import-opencode-go').click();
  await expect.poll(() => state.imports).toEqual([['opencode-go']]);
  await expect
    .poll(() =>
      page
        .locator('[data-instance-id="provider:p-opencode-go"] [data-testid="provider-status-mark"]')
        .getAttribute('data-status'),
    )
    .toBe('ok');
  expect(state.tests).toEqual([`p-opencode-go/${MODELS[0]?.id}`]);
  await expect(card.getByTestId('local-provider-row-opencode-go')).toHaveCount(0);
});

test('an existing provider shows Update key, replaces it, and reports the real failure', async ({
  page,
}) => {
  const state = world({
    providers: [record('anthropic-ultra', 'anthropic-ultra', 'anthropic-ultra-fp')],
  });
  await open(page, state);
  const card = page.getByTestId('local-provider-found');
  await expect(card.getByTestId('local-provider-import-anthropic-ultra')).toHaveText('更新密钥');
  await card.getByTestId('local-provider-import-anthropic-ultra').click();
  await expect
    .poll(() =>
      page
        .locator(
          '[data-instance-id="provider:p-anthropic-ultra"] [data-testid="provider-status-mark"]',
        )
        .getAttribute('data-status'),
    )
    .toBe('fail');
  expect(state.imports).toEqual([['anthropic-ultra']]);
  await expect(page.getByText('API key 无效或没有这个模型的权限')).toBeVisible();
  await expect(page.getByTestId('local-provider-row-anthropic-ultra')).toHaveCount(0);
});

test('an id Cairn cannot map is listed as unsupported with no action', async ({ page }) => {
  await open(page, world());
  const row = page.getByTestId('local-provider-row-acme');
  await expect(row).toContainText('还不支持');
  await expect(row.getByRole('button')).toHaveCount(0);
});

test('the import button is disabled while the request is in flight', async ({ page }) => {
  const state = world();
  let release = () => {};
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await open(page, state);
  const button = page.getByTestId('local-provider-import-deepseek');
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toContainText('导入中');
  release();
  await expect(page.getByTestId('local-provider-row-deepseek')).toHaveCount(0);
});

test('a browser build with no local file access shows nothing', async ({ page }) => {
  await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/claude-subscriptions') return json([]);
    if (path === '/api/teams/t1/devin-subscriptions') return json([]);
    if (path === '/api/teams/t1/antigravity-subscriptions') return json([]);
    if (path === '/api/teams/t1/doubao-subscriptions') return json({ subscriptions: [] });
    if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
    if (path === '/api/teams/t1/model-routing') return json({ edges: [], connections: [], quota: [] });
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [], canTestConnection: false });
    return undefined;
  });
  await page.goto('/app/resources/providers');
  await expect(page.getByTestId('providers-empty')).toBeVisible();
  await expect(page.getByTestId('local-provider-found')).toHaveCount(0);
});
