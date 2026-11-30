import type { Locator } from '@playwright/test';

export interface GlyphMismatch {
  index: number;
  char: string;
  editorOffset: number | null;
}

export function mirrorGlyphMismatches(field: Locator): Promise<GlyphMismatch[]> {
  return field.evaluate((el) => {
    const mirror = el.parentElement?.querySelector('[data-testid="mention-highlight"]');
    if (!(mirror instanceof HTMLElement)) throw new Error('Missing text mirror');
    const value = el.textContent ?? '';
    const out: { index: number; char: string; editorOffset: number | null }[] = [];
    const box = el.getBoundingClientRect();
    const offsetOf = (node: Node, offset: number) => {
      if (!el.contains(node)) return null;
      const prefix = document.createRange();
      prefix.selectNodeContents(el);
      prefix.setEnd(node, offset);
      return prefix.toString().length;
    };
    const walker = document.createTreeWalker(mirror, NodeFilter.SHOW_TEXT);
    let index = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      for (let offset = 0; offset < text.length; offset += 1, index += 1) {
        const char = text.data[offset] ?? '';
        if (index >= value.length || char === '\n' || char === ' ') continue;
        const range = document.createRange();
        range.setStart(text, offset);
        range.setEnd(text, offset + 1);
        const rect = range.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        if (rect.width <= 0 || y < box.top || y > box.bottom) continue;
        const hit = document.caretPositionFromPoint(rect.left + rect.width / 4, y);
        const editorOffset = hit === null ? null : offsetOf(hit.offsetNode, hit.offset);
        if (editorOffset !== index) out.push({ index, char, editorOffset });
      }
    }
    return out;
  });
}

export interface ListHang {
  markerLeft: number;
  textLeft: number;
  wrappedLefts: number[];
}

export function listItemHang(field: Locator, item: number): Promise<ListHang | null> {
  return field.evaluate((el, nth) => {
    const mirror = el.parentElement?.querySelector('[data-testid="mention-highlight"]');
    const marker = mirror?.querySelectorAll('[data-list-marker]')[nth];
    const body = marker?.nextElementSibling?.firstChild;
    if (!(marker instanceof HTMLElement) || !(body instanceof Text)) return null;
    const lead = /^ */.exec(body.data)?.[0].length ?? 0;
    const end = body.data.indexOf('\n') === -1 ? body.length : body.data.indexOf('\n');
    const glyph = (at: number) => {
      const range = document.createRange();
      range.setStart(body, at);
      range.setEnd(body, at + 1);
      return range.getBoundingClientRect();
    };
    const first = glyph(lead);
    const wrappedLefts: number[] = [];
    let top = first.top;
    for (let at = lead + 1; at < end; at += 1) {
      const rect = glyph(at);
      if (rect.top > top + rect.height / 2) {
        wrappedLefts.push(rect.left);
        top = rect.top;
      }
    }
    return { markerLeft: marker.getBoundingClientRect().left, textLeft: first.left, wrappedLefts };
  }, item);
}
