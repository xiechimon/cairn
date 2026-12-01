export const SCROLL_DISMISS = 100;
export const SETTLE_MS = 250;

export function replyableText(raw: string): string | null {
  const text = raw.trim();
  return text.length < 2 ? null : text;
}

export function scrolledAway(shownTop: number, currentTop: number): boolean {
  return Math.abs(currentTop - shownTop) > SCROLL_DISMISS;
}
