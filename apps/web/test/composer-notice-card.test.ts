import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Monitor } from 'lucide-react';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { runnerStep, SetupPrompt } from '../src/board/setup-prompt.js';
import { ComposerNotice } from '../src/components/chat/composer-notice.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { EN } from '../src/i18n/en.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { type TFunc, translate } from '../src/i18n/translate.js';

const zh: TFunc = (key, vars) => translate('zh', EN, key, vars);

function wrap(node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, null, node),
        }),
      ),
    }),
  );
}

function tagWithTestId(html: string, testId: string): string {
  return html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
}

describe('composer-area notices are one card above the composer', () => {
  test('the machine setup prompt is a card with a bold title, a visible sentence and an outline action', () => {
    const html = wrap(
      createElement(SetupPrompt, {
        step: { next: 'machine', models: { coordinator: true, tasks: true } },
        empty: false,
      }),
    );
    const card = tagWithTestId(html, 'setup-prompt');
    expect(card).toContain('data-variant="card"');
    expect(card).toContain('data-step="machine"');
    expect(card).toContain('bg-card');
    expect(html).not.toContain('data-slot="marker"');
    expect(tagWithTestId(html, 'setup-prompt-label')).toContain('font-semibold');
    expect(html).toContain('任务要在执行机上运行。添加一台电脑作为执行机后，等着的任务会自动开始。');
    const action = tagWithTestId(html, 'setup-prompt-action');
    expect(action).toContain('data-variant="outline"');
    expect(action).not.toMatch(/\bunderline\b/);
  });

  test('an offline remote Runner states the fix in one sentence and puts the command on its own copyable line', () => {
    const remote = runnerStep(
      [{ name: 'build-box', online: false, kind: 'remote' }],
      'cairn start',
      zh,
    );
    expect(remote.title).toBe('build-box 离线');
    expect(remote.why).toBe('在 build-box 上运行这条命令让它重新上线。上线后，等着的任务会自动开始。');
    expect(remote.why).not.toContain('`');
    expect(remote.command).toBe('cairn start');

    const many = runnerStep(
      [
        { name: 'build-box', online: false },
        { name: 'studio-mac', online: false },
      ],
      'cairn start',
      zh,
    );
    expect(many.title).toBe('2 台执行机都离线');
    expect(many.command).toBe('cairn start');

    const html = wrap(
      createElement(ComposerNotice, {
        icon: Monitor,
        tone: 'waiting',
        title: remote.title,
        why: remote.why,
        command: remote.command,
      }),
    );
    expect(html).toContain('data-testid="composer-notice-command"');
    expect(html).toContain('$ cairn start');
    expect(html).toContain('data-testid="composer-notice-copy"');
    expect(html).toContain('复制');
  });

  test('a missing model source is a card above the composer with one filled action, not a bar in its place', () => {
    const html = wrap(
      createElement(SetupPrompt, {
        step: { next: 'models', models: { coordinator: false, tasks: false } },
        empty: false,
      }),
    );
    const card = tagWithTestId(html, 'setup-prompt');
    expect(card).toContain('data-variant="card"');
    expect(card).toContain('data-step="models"');
    expect(html).toContain('接入一个模型来源（订阅、API key 或本地模型）后，Coordinator 就能回复你。');
    const action = tagWithTestId(html, 'setup-prompt-action');
    expect(action).toContain('data-variant="default"');
    expect(action).toContain('/app/settings/routing');

    const coordinatorOnly = wrap(
      createElement(SetupPrompt, {
        step: { next: 'models', models: { coordinator: false, tasks: true } },
        empty: false,
      }),
    );
    expect(coordinatorOnly).toContain('给 Coordinator 选一个可用的模型后，它就能回复你。');
    expect(coordinatorOnly).toContain('选 Coordinator 模型');
  });

  test('a dismissable card closes from an icon button with an accessible name', () => {
    const html = wrap(
      createElement(ComposerNotice, {
        icon: Monitor,
        title: 'studio-mac 离线',
        why: '上线后自动继续。',
        onDismiss: () => {},
        dismissTestId: 'notice-close',
      }),
    );
    expect(tagWithTestId(html, 'notice-close')).toContain('aria-label="收起"');
  });
});
