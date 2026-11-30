import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';
import { evidencePanelShot, evidenceShot } from './evidence.js';

const NOW = Date.UTC(2026, 10, 25, 15, 0);

const MIXED_USAGE = {
  rows: [
    {
      buildId: THREAD.id,
      model: 'anthropic-ultra/claude-haiku-5-5',
      input: 1200,
      output: 400,
      cacheRead: 12_000,
      cacheWrite: 300,
      costInput: 0.01,
      costOutput: 0.02,
      costCacheRead: 0.01,
      costCacheWrite: 0.01,
      costTotal: 0.05,
    },
    {
      buildId: THREAD.id,
      model: 'anthropic-ultra/claude-opus-5-5',
      input: 800,
      output: 300,
      cacheRead: 8_000,
      cacheWrite: 200,
      costInput: 0.02,
      costOutput: 0.03,
      costCacheRead: 0.01,
      costCacheWrite: 0.01,
      costTotal: 0.07,
    },
    {
      buildId: THREAD.id,
      model: 'claude-code/claude-opus-5-5',
      input: 900,
      output: 350,
      cacheRead: 9_000,
      cacheWrite: 150,
      costInput: 0.02,
      costOutput: 0.03,
      costCacheRead: 0.01,
      costCacheWrite: 0.01,
      costTotal: 0.07,
    },
    {
      buildId: THREAD.id,
      model: 'domestic-proxy/MiniMax-M3',
      input: 500,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      costInput: 0.005,
      costOutput: 0.005,
      costCacheRead: 0,
      costCacheWrite: 0,
      costTotal: 0.01,
    },
    {
      buildId: THREAD.id,
      model: 'workbuddy/deepseek-v4.1-flash',
      input: 600,
      output: 250,
      cacheRead: 0,
      cacheWrite: 0,
      costInput: 0.002,
      costOutput: 0.003,
      costCacheRead: 0,
      costCacheWrite: 0,
      costTotal: 0.005,
    },
    {
      buildId: THREAD.id,
      model: 'swe-2-1-medium',
      input: 1500,
      output: 600,
      cacheRead: 22_000,
      cacheWrite: 400,
      costInput: 0.03,
      costOutput: 0.04,
      costCacheRead: 0.01,
      costCacheWrite: 0.01,
      costTotal: 0.09,
    },
  ],
  durationSeconds: 94,
  engines: ['Claude Code', 'Devin'],
  machines: ['studioMac-0001.local', 'Studio-Mac-mini'],
  turns: 8,
  latest: {
    engine: 'Devin',
    engineRuntime: 'devin',
    model: {
      raw: 'swe-2-1-medium',
      provider: 'devin',
      providerLabel: 'Devin',
      modelId: 'swe-2-1-medium',
      modelName: 'SWE-2.1',
      runtime: 'devin',
    },
    machine: {
      id: 'm-mini',
      name: 'Studio-Mac-mini',
      osPlatform: 'darwin',
    },
  },
  models: [
    {
      raw: 'swe-2-1-medium',
      provider: 'devin',
      providerLabel: 'Devin',
      modelId: 'swe-2-1-medium',
      modelName: 'SWE-2.1',
      runtime: 'devin',
    },
    {
      raw: 'anthropic-ultra/claude-haiku-5-5',
      provider: 'anthropic-ultra',
      providerLabel: 'Anthropic Ultra',
      modelId: 'claude-haiku-5-5',
      modelName: 'Claude Haiku 5.5',
      runtime: 'pi',
    },
    {
      raw: 'anthropic-ultra/claude-opus-5-5',
      provider: 'anthropic-ultra',
      providerLabel: 'Anthropic Ultra',
      modelId: 'claude-opus-5-5',
      modelName: 'Claude Opus 5.5',
      runtime: 'pi',
    },
    {
      raw: 'claude-code/claude-opus-5-5',
      provider: 'claude-code',
      providerLabel: 'Claude Code',
      modelId: 'claude-opus-5-5',
      modelName: 'Claude Opus 5.5',
      runtime: 'claude-code',
    },
    {
      raw: 'domestic-proxy/MiniMax-M3',
      provider: 'domestic-proxy',
      providerLabel: 'Domestic Proxy',
      modelId: 'MiniMax-M3',
      modelName: 'MiniMax-M3',
      runtime: 'pi',
    },
    {
      raw: 'workbuddy/deepseek-v4.1-flash',
      provider: 'workbuddy',
      providerLabel: 'WorkBuddy',
      modelId: 'deepseek-v4.1-flash',
      modelName: 'DeepSeek V4.1 Flash',
      runtime: 'pi',
    },
  ],
  machineDetails: [
    { id: 'm-mini', name: 'Studio-Mac-mini', osPlatform: 'darwin' },
    { id: 'm-mac', name: 'studioMac-0001.local', osPlatform: 'darwin' },
  ],
};

async function setupCoordinator(page: Page, theme: 'light' | 'dark') {
  await page.addInitScript((value) => {
    localStorage.setItem('cairn.locale', 'en');
    localStorage.setItem('cairn-theme', value);
    let menuListener: ((cmd: string) => void) | null = null;
    (
      window as Window & {
        cairnDesktop?: unknown;
        __emitMenu?: (cmd: string) => void;
      }
    ).cairnDesktop = {
      menu: {
        subscribe: (fn: (cmd: string) => void) => {
          menuListener = fn;
          return () => {
            menuListener = null;
          };
        },
      },
    };
    (window as Window & { __emitMenu?: (cmd: string) => void }).__emitMenu = (cmd: string) => {
      menuListener?.(cmd);
    };
  }, theme);

  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        { id: 'm1', role: 'user', content: 'Inspect context usage', createdAt: NOW - 10_000 },
        { id: 'm2', role: 'assistant', content: 'Ready.', createdAt: NOW - 5_000 },
      ],
      machines: [
        {
          id: 'm-mini',
          name: 'Studio-Mac-mini',
          online: true,
          capabilities: { osPlatform: 'darwin' },
        },
        {
          id: 'm-mac',
          name: 'studioMac-0001.local',
          online: true,
          capabilities: { osPlatform: 'darwin' },
        },
      ],
    },
    (path, _route, json) => {
      if (path === '/api/teams/t1/chief') {
        return json({
          chief: {
            id: 'chief-u1-t1',
            userId: 'u1',
            teamId: 't1',
            agent: { agentId: 'agent-1' },
            lastTurnAt: NOW - 5_000,
            createdAt: 0,
            tz: null,
          },
          agentActor: {
            id: 'agent-1',
            displayName: 'r5-scribe',
            description: null,
            status: 'active',
            avatarUrl: null,
            provider: 'devin',
            modelId: 'swe-2-1-medium',
            thinkingLevel: null,
            tools: [],
            secrets: [],
            defaultSkill: null,
            skillsAllowlist: null,
            mcpServers: [],
          },
          context: {
            tokens: 48_000,
            contextWindow: 200_000,
            compactAt: 150_000,
            resume: 'warm',
            resumeExpiresAt: NOW + 300_000,
            cache: { read: 22_000, write: 400, input: 1500 },
          },
          usage: MIXED_USAGE,
          watches: [],
          wakes: [],
        });
      }
      if (path === '/api/teams/t1/model-sources') {
        return json({
          sources: [
            {
              runtime: 'devin',
              installed: true,
              hostname: 'Studio-Mac-mini',
              machineId: 'm-mini',
              models: [{ id: 'swe-2-1-medium', name: 'SWE-2.1' }],
            },
          ],
        });
      }
      if (path === '/api/teams/t1/usage/daily') {
        return json({
          days: [
            {
              date: '2026-11-25',
              coordinator: 50_000,
              tasks: 20_000,
              input: 5_000,
              output: 2_000,
              cacheRead: 62_000,
              cacheWrite: 1_000,
              models: {
                'swe-2-1-medium': 40_000,
                'anthropic-ultra/claude-opus-5-5': 30_000,
              },
              projects: {},
              todos: [],
              cost: 0.3,
            },
          ],
          models: [
            { key: 'swe-2-1-medium', name: 'SWE-2.1', provider: 'Devin' },
            {
              key: 'anthropic-ultra/claude-opus-5-5',
              name: 'Claude Opus 5.5',
              provider: 'Anthropic Ultra',
            },
          ],
          projects: [],
        });
      }
      return undefined;
    },
  );
}

test('usage page and routing settings render brand icons for models', async ({ page }) => {
  await setupCoordinator(page, 'light');
  await page.goto('/app/usage');
  const models = page.getByTestId('usage-models');
  await expect(models).toBeVisible();
  await expect(models).toContainText('SWE-2.1');
  expect(await models.locator('svg').count()).toBeGreaterThanOrEqual(2);
  await evidencePanelShot(page, 'after-usage-page-models.png', models);

  await page.goto('/app/settings/model');
  const defaultHint = page.getByTestId('routing-coordinator-default');
  if (await defaultHint.isVisible()) {
    await expect(defaultHint.locator('svg')).toHaveCount(1);
  }
});
