import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SidebarProjectRow } from '../src/components/shell/sidebar-project.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';

function renderRow(flat: boolean): string {
  return renderToStaticMarkup(
    createElement(TooltipProvider, {
      children: createElement(SidebarProjectRow, {
        name: 'long-archived-project-title-for-width-check',
        archived: '已归档',
        flat,
      }),
    }),
  );
}

function archivedTagSlice(html: string): string {
  const start = html.indexOf('data-slot="archived-tag"');
  expect(start).toBeGreaterThan(-1);
  const openEnd = html.indexOf('</span>', start);
  expect(openEnd).toBeGreaterThan(start);
  return html.slice(start, openEnd + '</span>'.length);
}

describe('Sidebar archived badge (S7)', () => {
  it('renders a 22px circular Archive icon without the text pill on flat archived rows', () => {
    const html = renderRow(true);
    const tag = archivedTagSlice(html);
    expect(tag).toContain('size-5.5');
    expect(tag).toContain('rounded-full');
    expect(tag).toContain('size-4');
    expect(tag).not.toContain('已归档');
    expect(html).toContain('aria-description="已归档"');
  });

  it('uses the same 22px circular Archive badge across flat and tree rows', () => {
    const flatTag = archivedTagSlice(renderRow(true));
    const treeTag = archivedTagSlice(renderRow(false));
    expect(flatTag).toBe(treeTag);
  });
});
