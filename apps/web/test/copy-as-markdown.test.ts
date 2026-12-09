import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { CopyIconButton } from '../src/components/copy-icon-button.js';
import { EN } from '../src/i18n/en.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { translate } from '../src/i18n/translate.js';

describe('Copy as Markdown copy and i18n wiring', () => {
  test('translates 复制为 Markdown and 已复制 in English locale', () => {
    expect(translate('en', EN, '复制为 Markdown')).toBe('Copy as Markdown');
    expect(translate('en', EN, '已复制')).toBe('Copied');
    expect(EN['复制为 Markdown']).toBe('Copy as Markdown');
  });

  test('CopyIconButton renders accessible label for Copy as Markdown', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(CopyIconButton, {
          text: '# Report',
          label: 'Copy as Markdown',
          copiedLabel: 'Copied',
          testId: 'copy-markdown',
        }),
      }),
    );
    expect(html).toContain('aria-label="Copy as Markdown"');
    expect(html).toContain('data-testid="copy-markdown"');
  });
});
