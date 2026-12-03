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
  panes?: readonly SidePanelPane[];
  activePane: SidePanelPane | null;
  activeFileKey?: string | null;
  lastFileKey?: string | null;
}): string {
  const noop = () => {};
  return renderToStaticMarkup(
    h(I18nProvider, {
      initialLocale: 'zh',
      children: h(
        TooltipProvider,
        null,
        h(SidePanelTabBar, {
          panes: over.panes ?? [],
          files: over.files,
          activePane: over.activePane,
          activeFileKey: over.activeFileKey ?? null,
          lastFileKey: over.lastFileKey ?? null,
          availablePanes: ['tasks', 'made', 'machines'],
          maximized: false,
          narrow: false,
          onSelectPane: noop,
          onClosePane: noop,
          onSelectFile: noop,
          onCloseFile: noop,
          onCloseOtherTabs: noop,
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
  it('names one open file once, in the title, and counts it on the files button', () => {
    const html = head({
      files: FILES.slice(0, 1),
      activePane: 'artifact',
      activeFileKey: 'att-report.md',
    });
    expect(count(html, 'artifact-name')).toBe(1);
    expect(tag(html, 'artifact-name')).toContain('data-name="调研报告.md"');
    expect(shownText(html).split('调研报告').length - 1).toBe(1);
    expect(tag(html, 'side-panel-files')).toContain('aria-label="打开的文件 1"');
    expect(count(html, 'artifact-tab')).toBe(0);
  });

  it('keeps five open files in one title and one count instead of five tabs', () => {
    const html = head({
      files: FILES,
      activePane: 'artifact',
      activeFileKey: 'att-page.html',
    });
    expect(count(html, 'artifact-name')).toBe(1);
    expect(tag(html, 'artifact-name')).toContain('data-name="求职看板.html"');
    expect(tag(html, 'side-panel-files')).toContain('aria-label="打开的文件 5"');
    expect(tag(html, 'side-panel-files')).toContain('aria-current="true"');
    for (const file of FILES.filter((item) => item.key !== 'att-page.html')) {
      expect(shownText(html)).not.toContain(file.name.replace(/\.[^.]+$/, ''));
    }
  });

  it('shows open panels as labelled icons apart from files and titles the active panel', () => {
    const html = head({
      files: FILES,
      panes: ['tasks', 'machines'],
      activePane: 'machines',
      lastFileKey: 'att-offer.pdf',
    });
    expect(count(html, 'side-panel-tab')).toBe(2);
    const machines = new RegExp('<[^>]*data-pane="machines"[^>]*>').exec(html)?.[0] ?? '';
    expect(machines).toContain('aria-label="执行机"');
    expect(machines).toContain('aria-current="true"');
    expect(new RegExp('<[^>]*data-pane="tasks"[^>]*>').exec(html)?.[0]).not.toContain(
      'aria-current',
    );
    expect(/data-testid="side-panel-title"[^>]*>(?:<[^>]*>)*执行机/.test(html)).toBe(true);
    expect(count(html, 'artifact-name')).toBe(0);
    expect(tag(html, 'side-panel-files')).toContain('aria-label="打开的文件 5"');
    expect(tag(html, 'side-panel-files')).not.toContain('aria-current');
  });

  it('has no files button when no file is open', () => {
    const html = head({ files: [], panes: ['tasks'], activePane: 'tasks' });
    expect(count(html, 'side-panel-files')).toBe(0);
    expect(count(html, 'side-panel-tab')).toBe(1);
  });
});
