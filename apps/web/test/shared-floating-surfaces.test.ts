import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_SRC = resolve(import.meta.dirname, '../src');
const source = (file: string) => readFileSync(resolve(WEB_SRC, file), 'utf8');

describe('the file comment composer and tray runner tile use shared primitives', () => {
  it('anchors the file comment composer on Popover', () => {
    expect(source('board/artifact/file-comments.tsx')).toContain('PopoverPrimitive.Positioner');
  });

  it('renders the tray runner tile with the shared Switch', () => {
    const trayPage = source('tray/tray-page.tsx');
    expect(trayPage).toContain('<Switch');
    expect(trayPage).toContain('id="tray-runner-switch"');
    expect(trayPage).not.toContain('tray-switch');
  });
});
