import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { User } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { SettingsNav } from '../src/components/settings/settings-nav.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { BackupSettingsSection } from '../src/resources/backup-settings-section.js';
import { SETTINGS_SECTION_IDS } from '../src/settings/settings-href.js';
import { SETTINGS_ROW_INDEX } from '../src/settings/settings-index.js';

const WEB_SRC = resolve(import.meta.dirname, '../src');

function readSrc(relPath: string): string {
  return readFileSync(resolve(WEB_SRC, relPath), 'utf8');
}

describe('settings-account-layout Direction 1', () => {
  it('promotes backup into SETTINGS_SECTION_IDS and maps all 4 backup rows to section backup', () => {
    expect(SETTINGS_SECTION_IDS).toContain('backup');
    const backupRows = SETTINGS_ROW_INDEX.filter((row) => row.section === 'backup').map(
      (row) => row.label,
    );
    expect(backupRows).toEqual(['自动备份', '导出数据', '导入数据', '历史备份']);
  });

  it('renders visible sidebar group headings and version footer slot in SettingsNav', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(SettingsNav, {
              groups: [
                {
                  heading: '通用',
                  items: [{ id: 'account', label: '账号', Icon: User }],
                },
                {
                  heading: '安全与数据',
                  items: [{ id: 'backup', label: '数据与备份', Icon: User }],
                },
              ],
              current: 'account',
              hrefFor: (id) => `/app/settings/${id}`,
              search: createElement('div', null, 'search'),
              footer: createElement('div', { 'data-testid': 'account-about' }, '开发版 · 1234567'),
            }),
          },
        ),
      ),
    );
    expect(html).not.toContain('sr-only');
    expect(html).toContain('>通用<');
    expect(html).toContain('>安全与数据<');
    expect(html).toContain('data-testid="settings-version-footer"');
    expect(html).toContain('data-testid="account-about"');
  });

  it('unifies desktop breadcrumb header and removes about/backup blocks from AccountPage', () => {
    const settingsPage = readSrc('settings/settings-page.tsx');
    expect(settingsPage).toContain("id: 'backup'");
    expect(settingsPage).toContain('SettingsVersionFooter');
    expect(settingsPage).toMatch(
      /data-testid="settings-title"[\s\S]*?data-testid="settings-head"/,
    );

    const accountPage = readSrc('routes/account-page.tsx');
    expect(accountPage).not.toContain('BackupSettingsSection');
    expect(accountPage).not.toContain('account-about');
    expect(accountPage).not.toContain('server-version');
    expect(accountPage).not.toContain('account-desktop-update-');
  });

  it('moves backup export explanation to InfoTip info= and renders Empty outside live managed mode', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(
          I18nProvider,
          { initialLocale: 'zh', children: createElement(BackupSettingsSection) },
        ),
      ),
    );
    expect(emptyHtml).toContain('data-testid="account-backup"');
    expect(emptyHtml).toContain('连接服务端后可管理自动备份与数据导入导出');

    const backupSection = readSrc('resources/backup-settings-section.tsx');
    expect(backupSection).not.toContain('<SettingsSection');
    expect(backupSection).not.toContain('min-w-28');
    expect(backupSection).toContain('<Empty');
    expect(backupSection).toContain("label={t('导出数据')}");
    expect(backupSection).toContain(
      "info={t('导出所有对话、任务、附件和配置到本地文件（不含密钥文件）')}",
    );
    expect(backupSection).not.toContain(
      "status={t('导出所有对话、任务、附件和配置到本地文件（不含密钥文件）')}",
    );
    expect(backupSection).toContain("t('下载备份')");
    expect(backupSection).toContain("t('选择文件')");
  });
});
