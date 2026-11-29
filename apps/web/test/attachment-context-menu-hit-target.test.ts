import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ComposerAttachmentTile } from '../src/components/composer-attachment-tile.js';
import { I18nProvider } from '../src/i18n/provider.js';

function tile(props: Parameters<typeof ComposerAttachmentTile>[0]): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ComposerAttachmentTile, props),
    }),
  );
}

function triggerOf(html: string, tag: 'button' | 'a'): string {
  const open = new RegExp(`<${tag}[\\s>]`).exec(html);
  if (open === null) return '';
  const from = open.index;
  const to = html.indexOf(`</${tag}>`, from);
  return html.slice(from, to < 0 ? html.length : to);
}

describe('attachment tiles keep media reachable for the context menu', () => {
  test('a sent image tile right-clicks the image, not an overlay on top of it', () => {
    const html = tile({
      name: 'shot.png',
      state: 'ready',
      imageSrc: '/api/attachments/att-shot',
      interactive: true,
      onPreview: () => {},
      testId: 'chief-sent-attachment',
    });
    expect(triggerOf(html, 'button')).toContain('<img');
  });

  test('a settled image tile right-clicks the image inside its link', () => {
    const html = tile({
      name: 'shot.png',
      state: 'ready',
      imageSrc: '/api/attachments/att-shot',
      interactive: true,
      href: '/api/attachments/att-shot',
    });
    expect(triggerOf(html, 'a')).toContain('<img');
  });

  test('a video preview is the hit target of its own trigger', () => {
    const html = tile({
      name: 'clip.mp4',
      state: 'ready',
      videoSrc: '/api/attachments/att-clip',
      interactive: true,
      onPreview: () => {},
    });
    const trigger = triggerOf(html, 'button');
    expect(trigger).toContain('<video');
    expect(trigger).not.toMatch(/<video[^>]*pointer-events-none/);
  });
});
