import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createMentionRegistry, registerMention } from '../src/overlay/mention-display.js';
import { MentionHighlight } from '../src/overlay/mention-highlight.js';

describe('MentionHighlight', () => {
  it('renders list markers as plain secondary-ink text with no chip while keeping other markdown syntax plain and mention chips styled', () => {
    const registry = createMentionRegistry();
    registerMention(registry, { kind: 'project', id: 'p1', label: 'X' });
    const text = [
      '1. 你好',
      '2. 测试',
      '10. 第十',
      '- 列表项',
      '# 标题',
      '> 引用',
      '`code` **粗体** @X',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(MentionHighlight, {
        text,
        registry,
        textareaRef: { current: null },
      }),
    );

    const markers = [...html.matchAll(/<span[^>]*data-list-marker="(?:ordered|bullet)"[^>]*>/g)].map(
      (match) => match[0],
    );
    expect(markers).toHaveLength(4);
    for (const tag of markers) {
      expect(tag).toContain('text-content-secondary');
      expect(tag).not.toMatch(/bg-|rounded-|--spot-soft|--spot-text-on-tint|inset-ring/);
    }

    expect(html).toContain('<span> 列表项\n# 标题\n&gt; 引用\n`code` **粗体** </span>');

    const mention = /<span[^>]*data-mention-kind="project"[^>]*>/.exec(html)?.[0];
    expect(mention).toBeDefined();
    expect(mention).toContain('bg-secondary text-content-secondary');
  });

  it('does not mark empty text, unspaced prefixes, or mid-line tokens as list markers', () => {
    const registry = createMentionRegistry();
    for (const text of ['', '1.无空格', '-无空格', '正文 1. 中间\n正文 - 中间']) {
      const html = renderToStaticMarkup(
        createElement(MentionHighlight, {
          text,
          registry,
          textareaRef: { current: null },
        }),
      );
      expect(html).not.toContain('data-list-marker=');
    }
  });

  it('moves no glyph off the textarea caret: mirror spans carry only ink, fill and corners, and nothing indents the textarea', () => {
    const registry = createMentionRegistry();
    registerMention(registry, { kind: 'skill', id: 's1', label: 'code-review' });
    const html = renderToStaticMarkup(
      createElement(MentionHighlight, {
        text: '1. 你好\n2. 请 @code-review 看一下\n- 子项',
        registry,
        textareaRef: { current: null },
      }),
    );
    const classes = [...html.matchAll(/<span[^>]*class="([^"]*)"/g)].flatMap((match) =>
      (match[1] ?? '').split(/\s+/),
    );
    expect(classes.length).toBeGreaterThan(0);
    for (const cls of classes) {
      expect(cls).toMatch(/^(?:text-content-|text-\(--|bg-|rounded-|box-decoration-)/);
    }
    const source = readFileSync(new URL('../src/overlay/mention-highlight.tsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\.style\.(?:textIndent|paddingLeft|letterSpacing|wordSpacing)\s*=/);
  });
});
