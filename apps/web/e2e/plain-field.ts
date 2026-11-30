import { expect, type Locator, type Page } from '@playwright/test';
import { readPlainValue } from '../src/overlay/plain-text';

export function draftOf(field: Locator): Promise<string> {
  return field.evaluate(readPlainValue);
}

export function expectDraft(field: Locator) {
  return expect.poll(() => draftOf(field));
}

export function caretOf(field: Locator): Promise<number | null> {
  return field.evaluate((el) => {
    const selection = document.getSelection();
    if (selection === null || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!el.contains(range.endContainer)) return null;
    const prefix = document.createRange();
    prefix.selectNodeContents(el);
    prefix.setEnd(range.endContainer, range.endOffset);
    return prefix.toString().length;
  });
}

export function setCaret(field: Locator, start: number, end = start): Promise<void> {
  return field.evaluate(
    (el, [from, to]) => {
      (el as HTMLElement).focus();
      const point = (offset: number) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let left = offset;
        let last: Text | null = null;
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const text = node as Text;
          if (left <= text.length) return { node: text as Node, offset: left };
          left -= text.length;
          last = text;
        }
        return last === null ? { node: el, offset: 0 } : { node: last as Node, offset: last.length };
      };
      const a = point(from);
      const b = point(to);
      const range = document.createRange();
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    },
    [start, end] as const,
  );
}

export async function imeCompose(page: Page, steps: string[], commit?: string): Promise<void> {
  const client = await page.context().newCDPSession(page);
  for (const text of steps) {
    await client.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  }
  if (commit !== undefined) await client.send('Input.insertText', { text: commit });
  await client.detach();
}

export function pastePlain(field: Locator, text: string): Promise<void> {
  return field.evaluate((el, pasted) => {
    const data = new DataTransfer();
    data.setData('text/plain', pasted);
    const paste = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    el.dispatchEvent(paste);
    if (paste.defaultPrevented) return;
    el.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertFromPaste',
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}
