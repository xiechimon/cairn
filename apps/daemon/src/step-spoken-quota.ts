import {
  type ProviderConfig,
  parseQuotaResumeMs,
  QUOTA_BLOCK_REASON_MAX_CHARS,
  type QuotaBlock,
} from '@cairn/shared';

const NOTICE_MAX_CHARS = 600;
const NOTICE_MAX_LINES = 4;
const NOTICE_HEAD_CHARS = 60;

const QUOTA_NOTICE_RE =
  /(?:额度|余额|配额)(?:已|已经)?(?:用完|用尽|耗尽|不足)|(?:免费|每日|本月|今日)额度|insufficient\s+(?:quota|credit|balance|credits)|\bquota\s+(?:exhausted|exceeded|reached)|(?:usage|credit)\s+limit\s+(?:reached|exceeded)|reached\s+your\s+(?:usage|quota|credit)\s+limit|you(?:'ve|’ve)\s+reached\s+your\s+limit/i;

const CAPACITY_NOTICE_RE =
  /rate[ _-]?limit|too\s+many\s+requests|请求过于频繁|触发限流|并发限制|\blimit\s+(?:will\s+)?(?:reset|be\s+reset)\b/i;

const CHINESE_DATE_RE = /\d{1,2}\s*月\s*\d{1,2}\s*(?:日|号)/;

export interface SpokenMessage {
  role: string;
  content: unknown;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block: unknown) => {
      if (block === null || typeof block !== 'object') return [];
      const { type, text } = block as { type?: unknown; text?: unknown };
      return type === 'text' && typeof text === 'string' ? [text] : [];
    })
    .join('\n');
}

export function onlySpokenText(messages: readonly SpokenMessage[]): string | null {
  let spoken: string | null = null;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const text = textOf(message.content).trim();
    if (text === '') continue;
    if (spoken !== null) return null;
    spoken = text;
  }
  return spoken;
}

function noticeKind(head: string): 'quota' | 'capacity' | null {
  if (CAPACITY_NOTICE_RE.test(head)) return 'capacity';
  if (QUOTA_NOTICE_RE.test(head)) return 'quota';
  return null;
}

function looksLikeRuntimeNotice(text: string): boolean {
  if (text.length > NOTICE_MAX_CHARS) return false;
  if ((text.match(/\n/g) ?? []).length > NOTICE_MAX_LINES) return false;
  return !/^#{1,6}\s/m.test(text);
}

export function noticeTimeZoneOf(text: string): string | undefined {
  return CHINESE_DATE_RE.test(text) ? 'Asia/Shanghai' : undefined;
}

export function spokenQuotaBlock(input: {
  messages: readonly SpokenMessage[];
  provider: ProviderConfig | null;
  now?: number;
}): QuotaBlock | null {
  const text = onlySpokenText(input.messages);
  if (text === null || !looksLikeRuntimeNotice(text)) return null;
  const kind = noticeKind(text.slice(0, NOTICE_HEAD_CHARS));
  if (kind === null) return null;
  const retryAfterMs = parseQuotaResumeMs(text, input.now ?? Date.now(), noticeTimeZoneOf(text));
  if (retryAfterMs === null) return null;
  return {
    kind,
    providerId: input.provider?.providerId ?? 'unknown',
    ...(input.provider?.label !== undefined ? { label: input.provider.label } : {}),
    reason: text.slice(0, QUOTA_BLOCK_REASON_MAX_CHARS),
    retryAfterMs,
  };
}
