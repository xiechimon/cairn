import type { Locator } from '@playwright/test';

export interface GlyphMismatch {
  index: number;
  char: string;
  textareaOffset: number | null;
}

export function mirrorGlyphMismatches(textarea: Locator): Promise<GlyphMismatch[]> {
  return textarea.evaluate((node) => {
    const ta = node as HTMLTextAreaElement;
    const mirror = ta.parentElement?.querySelector('[data-testid="mention-highlight"]');
    if (!(mirror instanceof HTMLElement)) throw new Error('Missing text mirror');
    const out: { index: number; char: string; textareaOffset: number | null }[] = [];
    const box = ta.getBoundingClientRect();
    const walker = document.createTreeWalker(mirror, NodeFilter.SHOW_TEXT);
    let index = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      for (let offset = 0; offset < text.length; offset += 1, index += 1) {
        const char = text.data[offset] ?? '';
        if (index >= ta.value.length || char === '\n' || char === ' ') continue;
        const range = document.createRange();
        range.setStart(text, offset);
        range.setEnd(text, offset + 1);
        const rect = range.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        if (rect.width <= 0 || y < box.top || y > box.bottom) continue;
        const hit = document.caretPositionFromPoint(rect.left + rect.width / 4, y);
        const textareaOffset = hit?.offsetNode === ta ? hit.offset : null;
        if (textareaOffset !== index) out.push({ index, char, textareaOffset });
      }
    }
    return out;
  });
}
