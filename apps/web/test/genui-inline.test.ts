import { describe, expect, it } from 'vitest';
import { inlineSegments, parseChatMarkdown } from '../src/lib/markdown.js';

describe('genui inline tags in markdown', () => {
  it('rewrites a self-contained inline catalog tag in prose', () => {
    const segs = inlineSegments('status: <Icon name="x-circle" color="danger" inline/> done');
    const inline = segs.filter((s) => s.style === 'genui-inline');
    expect(inline).toHaveLength(1);
    expect(inline[0]).toMatchObject({
      style: 'genui-inline',
      genuiTag: 'Icon',
      genuiProps: { name: 'x-circle', color: 'danger', inline: true },
    });
  });

  it('rewrites tags inside a GFM table cell', () => {
    const blocks = parseChatMarkdown('| a | b |\n|---|---|\n| <Icon name="check"/> | x |');
    expect(blocks).toHaveLength(1);
    const table = blocks[0];
    expect(table?.kind).toBe('table');
    if (table?.kind === 'table') {
      const cell = table.rows[0]?.[0] ?? [];
      expect(cell.some((s) => s.style === 'genui-inline' && s.genuiTag === 'Icon')).toBe(true);
    }
  });

  it('leaves unterminated tags as plain text while streaming', () => {
    const segs = inlineSegments('status: <Icon name="x-ci');
    expect(segs.some((s) => s.style === 'genui-inline')).toBe(false);
    expect(segs.map((s) => s.text).join('')).toContain('<Icon name="x-ci');
  });

  it('merges a tag pair wrapping plain text into one inline segment', () => {
    const segs = inlineSegments('服务在线 <Badge tone="success">running</Badge> 其余正常');
    const inline = segs.filter((s) => s.style === 'genui-inline');
    expect(inline).toHaveLength(1);
    expect(inline[0]).toMatchObject({
      style: 'genui-inline',
      genuiTag: 'Badge',
      genuiProps: { tone: 'success' },
      genuiText: 'running',
    });
  });

  it('leaves a tag pair with formatted children untouched', () => {
    const segs = inlineSegments('a <Badge tone="success">*bold*</Badge> b');
    expect(segs.some((s) => s.style === 'genui-inline')).toBe(false);
  });

  it('leaves non-allowlist catalog tags untouched', () => {
    const segs = inlineSegments('<Button label="go"/>');
    expect(segs.some((s) => s.style === 'genui-inline')).toBe(false);
  });

  it('leaves expression props untouched', () => {
    const segs = inlineSegments('<Icon name={which}/>');
    expect(segs.some((s) => s.style === 'genui-inline')).toBe(false);
  });

  it('detects unclosed genui fences and tracks normalized offset', () => {
    const streaming = parseChatMarkdown('Intro\n\n```genui\n<Card><Text>hi</Text>');
    const code = streaming.find((b) => b.kind === 'code');
    expect(code).toMatchObject({
      kind: 'code',
      lang: 'genui',
      incomplete: true,
      offset: 7,
    });

    const closed = parseChatMarkdown('Intro\n\n```genui\n<Card><Text>hi</Text></Card>\n```');
    const closedCode = closed.find((b) => b.kind === 'code');
    expect(closedCode).toMatchObject({
      kind: 'code',
      lang: 'genui',
      offset: 7,
    });
    expect(closedCode && 'incomplete' in closedCode ? closedCode.incomplete : undefined).toBeUndefined();
  });
});
