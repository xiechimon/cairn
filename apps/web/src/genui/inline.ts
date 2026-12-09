/**
 * Inline catalog tag parser for Cairn's marked-based markdown pipeline.
 *
 * Recognizes two shapes in `marked` inline token streams:
 * - self-closing `<Icon ... />` (or single-token `<Badge ...>text</Badge>`)
 * - pair form `<Badge ...>text</Badge>` across adjacent `html` / `text` / `html` tokens
 *
 * Only `GENUI_INLINE_TAGS` (`Icon`, `Badge`) with literal props and plain-text
 * children are rewritten to `'genui-inline'` `DocSegment`s. Unclosed streaming
 * tags, `{expr}` props, nested tags, and non-allowlisted tags are left untouched.
 */
import type { Token } from 'marked';
import type { DocSegment } from '../fixtures/records.js';
import { GENUI_INLINE_TAGS } from './catalog.js';
import { parseView, type UiElement, type UiNode } from './engine/index.js';

function singleInlineElement(node: UiNode): UiElement | undefined {
  if (node.kind !== 'element' || node.tag !== '#fragment') return undefined;
  const elements = node.children.filter((child) => child.kind === 'element');
  if (elements.length !== 1) return undefined;
  const only = elements[0];
  return only?.kind === 'element' ? only : undefined;
}

function literalProps(element: UiElement): Record<string, unknown> | undefined {
  if (!GENUI_INLINE_TAGS.has(element.tag)) return undefined;
  const props: Record<string, unknown> = {};
  for (const prop of element.props) {
    if (prop.spread || prop.value.kind !== 'literal') return undefined;
    props[prop.name] = prop.value.value;
  }
  return props;
}

function plainChildrenText(element: UiElement): string | undefined {
  let out = '';
  for (const child of element.children) {
    if (child.kind !== 'text') return undefined;
    for (const part of child.parts) {
      if (typeof part !== 'string') return undefined;
      out += part;
    }
  }
  return out;
}

export function parseGenuiInlineTag(
  source: string,
): { tag: string; props: Record<string, unknown>; text?: string } | undefined {
  let element: UiElement | undefined;
  try {
    element = singleInlineElement(parseView(source));
  } catch {
    element = undefined;
  }
  if (!element) return undefined;
  const props = literalProps(element);
  if (!props) return undefined;
  const text = plainChildrenText(element);
  if (text === undefined) return undefined;
  return element.children.length > 0
    ? { tag: element.tag, props, text }
    : { tag: element.tag, props };
}

function parseOpenTag(source: string): { tag: string; props: Record<string, unknown> } | undefined {
  if (source.includes('/>')) return undefined;
  return parseGenuiInlineTag(source.replace(/>\s*$/, '/>'));
}

function parseCloseTag(source: string): string | undefined {
  const match = source.trim().match(/^<\/([a-zA-Z][\w-]*)\s*>$/);
  return match?.[1];
}

export function matchGenuiInlineTokens(
  tokens: readonly Token[],
  index: number,
): { segment: DocSegment; consumed: number } | undefined {
  const token = tokens[index];
  if (!token || token.type !== 'html') return undefined;

  const selfOrComplete = parseGenuiInlineTag(token.raw);
  if (selfOrComplete) {
    return {
      segment: {
        text: selfOrComplete.text ?? '',
        style: 'genui-inline',
        genuiTag: selfOrComplete.tag,
        genuiProps: selfOrComplete.props,
        ...(selfOrComplete.text !== undefined ? { genuiText: selfOrComplete.text } : {}),
      },
      consumed: 1,
    };
  }

  const open = parseOpenTag(token.raw);
  if (!open) return undefined;

  for (let j = index + 1; j < tokens.length; j++) {
    const sibling = tokens[j];
    if (!sibling) break;
    if (sibling.type === 'html') {
      if (parseCloseTag(sibling.raw) === open.tag) {
        const inner = tokens.slice(index + 1, j);
        if (
          inner.length > 0 &&
          inner.every(
            (part) =>
              part.type === 'text' &&
              (!('tokens' in part) || !Array.isArray(part.tokens) || part.tokens.length === 0),
          )
        ) {
          const text = inner
            .map((part) => ('text' in part && typeof part.text === 'string' ? part.text : part.raw))
            .join('');
          return {
            segment: {
              text,
              style: 'genui-inline',
              genuiTag: open.tag,
              genuiProps: open.props,
              genuiText: text,
            },
            consumed: j - index + 1,
          };
        }
      }
      break;
    }
    if (sibling.type !== 'text') break;
  }

  return undefined;
}
