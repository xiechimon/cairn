import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';
import { SETTINGS_ROW_INDEX } from '../src/settings/settings-index.js';

describe('Local scripts API settings integration', () => {
  it('indexes local scripts API under account settings with English copy', () => {
    const entry = SETTINGS_ROW_INDEX.find((row) => row.label === '本地脚本接口');
    expect(entry).toBeDefined();
    expect(entry?.section).toBe('account');
    expect(EN['本地脚本']).toBe('Local scripts');
    expect(EN['本地脚本接口']).toBe('Local scripts API');
  });

  it('wires Local scripts API toggle and endpoint status into AccountPage', () => {
    const accountPage = readFileSync(
      resolve(import.meta.dirname, '../src/routes/account-page.tsx'),
      'utf8',
    );
    expect(accountPage).toContain('local-api-toggle');
    expect(accountPage).toContain('local-api-url');
    expect(accountPage).toContain('useLocalApi');
  });
});
