import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { checkUiGuidelines } from '../../../scripts/ui-guidelines-gate.mjs';
import { SettingsCard, SettingsFlat, SettingsRow } from '../src/components/settings-list.js';
import { SignInView } from '../src/components/sign-in-view.js';
import { I18nProvider } from '../src/i18n/provider.js';

const WEB_SRC = resolve(import.meta.dirname, '../src');

describe('settings UI audit fixes', () => {
  it('flags bare describeError calls without serverText: false in ui-guidelines-gate C5', () => {
    const bad = checkUiGuidelines({
      isolated: true,
      files: {
        'apps/web/src/resources/sample.tsx':
          "import { describeError } from '../lib/error-copy.js';\nexport const msg = (err: unknown, t: (s: string) => string) => describeError(err, t);\n",
      },
    });
    expect(bad.ok).toBe(false);
    expect(bad.violations.some((v) => v.rule === 'C5')).toBe(true);

    const good = checkUiGuidelines({
      isolated: true,
      files: {
        'apps/web/src/resources/sample.tsx':
          "import { describeError } from '../lib/error-copy.js';\nexport const msg = (err: unknown, t: (s: string) => string) => describeError(err, t, { serverText: false });\n",
      },
    });
    expect(good.violations.filter((v) => v.rule === 'C5')).toEqual([]);
  });

  it('renders media, actions, waiting status, and cancel button in SignInView', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(SignInView, {
          testId: 'tailnet-login',
          media: createElement('span', { 'data-testid': 'qr-slot' }, 'QR'),
          actions: createElement('a', { href: 'https://example.com/auth' }, 'Open'),
          waiting: '登录后自动开启',
          cancelTestId: 'tailnet-login-cancel',
          onCancel: () => {},
        }),
      }),
    );
    expect(html).toContain('data-testid="tailnet-login"');
    expect(html).toContain('data-testid="qr-slot"');
    expect(html).toContain('登录后自动开启');
    expect(html).toContain('data-testid="tailnet-login-cancel"');
  });

  it('renders canonical Separator inside SettingsFlat cards', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsFlat, {
        children: createElement(SettingsCard, {
          children: createElement(SettingsRow, { label: 'Row', children: 'Value' }),
        }),
      }),
    );
    expect(html).toContain('data-slot="separator"');
  });

  it('keeps raw server error strings out of visible settings surfaces and uses shared primitives', () => {
    const phones = readFileSync(resolve(WEB_SRC, 'resources/phones-panel.tsx'), 'utf8');
    expect(phones).not.toContain('· {view.row.lastError}');
    expect(phones).toContain('view.row.lastError');

    const skillDialog = readFileSync(resolve(WEB_SRC, 'resources/skill-dialog.tsx'), 'utf8');
    expect(skillDialog).not.toContain('>{error.detail}<');
    expect(skillDialog).toContain("title={error.detail !== '' ? error.detail : undefined}");

    const skillImport = readFileSync(
      resolve(WEB_SRC, 'resources/skill-import-dialog.tsx'),
      'utf8',
    );
    expect(skillImport).not.toContain('>{error.detail}<');
    expect(skillImport).toContain('<Empty');

    const remoteAccess = readFileSync(resolve(WEB_SRC, 'routes/remote-access-page.tsx'), 'utf8');
    expect(remoteAccess).toContain('<SignInView');
    expect(remoteAccess).toContain('<Empty');

    const settingsSearch = readFileSync(
      resolve(WEB_SRC, 'components/settings/settings-search.tsx'),
      'utf8',
    );
    expect(settingsSearch).toContain('<PopoverContent');
    expect(settingsSearch).toContain('<Empty');
  });
});
