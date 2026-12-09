import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { FileTarget } from '../src/board/file-pane.js';
import type { SidePanelPane } from '../src/board/side-panel-panes.js';
import { SidePanelTabBar } from '../src/board/side-panel-tab-bar.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

const FILES: FileTarget[] = [
  { key: 'att-report.md', name: '调研报告.md' },
  { key: 'att-offer.pdf', name: 'offer 条款.pdf' },
  { key: 'att-pay.csv', name: '薪资对比.csv' },
  { key: 'att-page.html', name: '求职看板.html' },
  { key: 'att-shot.png', name: '岗位详情.png' },
];

function head(over: {
  files: readonly FileTarget[];
  activePane: SidePanelPane | null;
  activeFileKey?: string | null;
}): string {
  const noop = () => {};
  return renderToStaticMarkup(
    h(I18nProvider, {
      initialLocale: 'zh',
      children: h(
        TooltipProvider,
        null,
        h(SidePanelTabBar, {
          files: over.files,
          activePane: over.activePane,
          activeFileKey: over.activeFileKey ?? null,
          maximized: false,
          narrow: false,
          onSelectFile: noop,
          onCloseFile: noop,
          onCloseOtherFiles: noop,
          onToggleMaximized: noop,
          onCollapse: noop,
          children: null,
        }),
      ),
    }),
  );
}

const count = (html: string, testId: string) => html.split(`data-testid="${testId}"`).length - 1;

const shownText = (html: string) => html.replace(/<[^>]*>/g, ' ');

function tag(html: string, testId: string): string {
  return new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? '';
}

describe('side panel head', () => {
  it('names one open file once, in the title, with zero tab or files-counter chrome', () => {
    const html = head({
      files: FILES.slice(0, 1),
      activePane: 'artifact',
      activeFileKey: 'att-report.md',
    });
    expect(count(html, 'artifact-name')).toBe(1);
    expect(tag(html, 'artifact-name')).toContain('data-name="调研报告.md"');
    expect(shownText(html).split('调研报告').length - 1).toBe(1);
    expect(count(html, 'side-panel-files')).toBe(0);
    expect(count(html, 'side-panel-tab')).toBe(0);
    expect(count(html, 'side-panel-add')).toBe(0);
    expect(count(html, 'artifact-tab')).toBe(0);
  });

  it('keeps five open files in one title dropdown instead of tabs or a files badge', () => {
    const html = head({
      files: FILES,
      activePane: 'artifact',
      activeFileKey: 'att-page.html',
    });
    expect(count(html, 'artifact-name')).toBe(1);
    expect(tag(html, 'artifact-name')).toContain('data-name="求职看板.html"');
    expect(count(html, 'side-panel-files')).toBe(0);
    expect(count(html, 'side-panel-tab')).toBe(0);
    expect(count(html, 'side-panel-add')).toBe(0);
    for (const file of FILES.filter((item) => item.key !== 'att-page.html')) {
      expect(shownText(html)).not.toContain(file.name.replace(/\.[^.]+$/, ''));
    }
  });

  it('titles the active pane as plain text with maximize and close buttons and no tab bar', () => {
    const html = head({
      files: FILES,
      activePane: 'machines',
      activeFileKey: null,
    });
    expect(count(html, 'side-panel-tab')).toBe(0);
    expect(count(html, 'side-panel-add')).toBe(0);
    expect(count(html, 'side-panel-files')).toBe(0);
    expect(count(html, 'artifact-name')).toBe(0);
    const title = tag(html, 'side-panel-title');
    expect(title.startsWith('<span ')).toBe(true);
    expect(title).not.toContain('aria-haspopup');
    expect(/data-testid="side-panel-title"[^>]*>执行机<\/span>/.test(html)).toBe(true);
    expect(count(html, 'side-panel-maximize')).toBe(1);
    expect(count(html, 'side-panel-close')).toBe(1);
  });

  it('suppresses the outer header when hideHead is true while rendering children', () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(
          TooltipProvider,
          null,
          h(SidePanelTabBar, {
            files: FILES,
            activePane: 'tasks',
            activeFileKey: null,
            maximized: false,
            narrow: false,
            hideHead: true,
            onSelectFile: noop,
            onCloseFile: noop,
            onCloseOtherFiles: noop,
            onToggleMaximized: noop,
            onCollapse: noop,
            children: h('div', { 'data-testid': 'merged-child' }, 'Tasks'),
          }),
        ),
      }),
    );
    expect(count(html, 'side-panel-head')).toBe(0);
    expect(count(html, 'side-panel-title')).toBe(0);
    expect(count(html, 'side-panel-maximize')).toBe(0);
    expect(count(html, 'side-panel-close')).toBe(0);
    expect(count(html, 'merged-child')).toBe(1);
  });
});
