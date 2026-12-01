import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LucideAlertTriangle } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ToolbarRule } from '../src/board/artifact/artifact-toolbar.js';
import { NoticeBanner } from '../src/components/notice-banner.js';
import { DocPane } from '../src/detail/docpane.js';
import { I18nProvider } from '../src/i18n/provider.js';

const WEB_SRC = resolve(import.meta.dirname, '../src');

describe('non-settings UI audit fixes', () => {
  it('renders Separator in ToolbarRule and NoticeBanner footer, and Empty in DocPane', () => {
    const ruleHtml = renderToStaticMarkup(createElement(ToolbarRule));
    expect(ruleHtml).toContain('data-slot="separator"');
    expect(ruleHtml).toContain('data-orientation="vertical"');

    const bannerHtml = renderToStaticMarkup(
      createElement(NoticeBanner, {
        tone: 'warning',
        icon: LucideAlertTriangle,
        title: 'Notice',
        footer: 'Footer text',
      }),
    );
    expect(bannerHtml).toContain('data-slot="separator"');

    const docHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(DocPane, { doc: undefined }),
      }),
    );
    expect(docHtml).toContain('data-slot="empty"');
    expect(docHtml).toContain('暂无方案');
  });

  it('migrates project-new C5 sites off raw server text', () => {
    const projectNew = readFileSync(resolve(WEB_SRC, 'pages/project-new-page.tsx'), 'utf8');
    expect(projectNew).not.toContain('：{disconnectReason}');
    expect(projectNew).toContain("t('请求未通过，请检查填写内容后重试。')");
    expect(projectNew).toContain('if (inlineHandled) markErrorSurfaced(error);');
  });
});
