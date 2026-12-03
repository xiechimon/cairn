import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FileSwitcher, LABEL_BELOW_FULL } from '../src/board/side-panel-head.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

function render(name: string): string {
  return renderToStaticMarkup(
    h(I18nProvider, {
      initialLocale: 'zh',
      children: h(
        TooltipProvider,
        null,
        h(FileSwitcher, { name, menu: h('div', null, 'menu') }),
      ),
    }),
  );
}

describe('FileSwitcher title shrink', () => {
  it('clips a long title inside its own button so it never covers a control or the panel edge', () => {
    const html = render('核实并重写简历 Cairn 与 szsq 条目.md');
    const match = /data-testid="artifact-name"[^>]*class="([^"]+)"/.exec(html);
    const classes = (match?.[1] ?? '').split(/\s+/);
    expect(classes).toContain('shrink');
    expect(classes).not.toContain('shrink-0');
    expect(classes).toContain('overflow-hidden');
    expect(classes).toContain('min-w-7');
  });

  it('drops the extension suffix with the labels when the panel is too narrow for words', () => {
    const html = render('pricing.html');
    expect(html).toContain(LABEL_BELOW_FULL);
    expect(html).toContain('· HTML');
  });
});
