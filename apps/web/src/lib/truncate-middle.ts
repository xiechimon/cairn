const ELLIPSIS = '…';

export function truncateMiddle(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const dot = text.lastIndexOf('.');
  const ext = dot > 0 && text.length - dot <= 6 ? Array.from(text.slice(dot)) : [];
  const keep = max - 1 - ext.length;
  const tail = Math.floor(keep / 3);
  const head = keep - tail;
  const stem = chars.slice(0, chars.length - ext.length);
  return [...stem.slice(0, head), ELLIPSIS, ...stem.slice(stem.length - tail), ...ext].join('');
}

export function citationLabel(href: string): string {
  if (!URL.canParse(href)) return truncateMiddle(href, 40);
  const url = new URL(href);
  const host = url.hostname.replace(/^www\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  const last = parts.at(-1);
  const label =
    last === undefined ? host : `${host}/${parts.length > 1 ? `${ELLIPSIS}/` : ''}${last}`;
  return truncateMiddle(label, 40);
}
