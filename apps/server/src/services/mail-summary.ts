import { type Locale, serverText } from '@cairn/shared';

export const MAIL_SUMMARY_MAX_CHARS = 120;

const GONE = '…';
const MESSAGE_START = /^[\s\S]{0,2000}/u;
const ANY_FULL_STOP = '[.\\u3002\\uff61]';
const HAN_DIGITS = '\\u96f6\\u4e00\\u4e8c\\u4e09\\u56db\\u4e94\\u516d\\u4e03\\u516b\\u4e5d';

const URL_WITH_SCHEME = /[a-z][a-z\d+.-]*:\/\/[\x21-\x7e]*/giu;
const WEB_PREFIX_TOKEN = /[\x21-\x7e]*www\.\S*/giu;
const PERCENT_ENCODED_TOKEN = /\S*%[\da-f]{2}\S*/giu;
const DOMAIN_OR_ADDRESS = new RegExp(
  `(?:[\\w.%+-]+@)?(?:[a-z\\d-]+${ANY_FULL_STOP})+[a-z]{2,24}\\b(?:[:/?#][\\x21-\\x7e]*)?`,
  'giu',
);
const DOT_JOINING_WORDS = /(?<=[\p{L}\p{N}\p{M}])\.(?=[\p{L}\p{M}]{2})/gu;
const MARKDOWN_LINK_TARGET = /(?<=\])\([^)]*\)?/gu;
const ANGLE_TOKEN = /<[^<>\s]{1,80}>/gu;
const LETTERS_WITH_DIGITS =
  /(?<![a-z\d_])(?=[a-z\d_]*\d)(?=[a-z\d_]*[a-z])[a-z\d_]{5,}(?![a-z\d_])/giu;
const DIGIT_RUNS = [
  ...['[\\p{Nd}\\p{No}]', `[\\p{Nl}${HAN_DIGITS}]`].map(
    (digit) => new RegExp(`${digit}(?:[^\\p{L}\\p{N}]*${digit})*`, 'gu'),
  ),
  new RegExp(`[\\p{N}${HAN_DIGITS}]{4,}`, 'gu'),
];
const TIME_DATE_OR_SMALL_AMOUNT =
  /(?<!\d)(?<!\d\.)(?:(?:[01]?\d|2[0-3])[:\uff1a][0-5]\d|(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])|\d{1,3}\.\d{1,2})(?!\.?\d)/gu;

function digitCount(text: string): number {
  return Array.from(text.replace(/[^\p{L}\p{N}]/gu, '')).length;
}

function keepsDigitRun(run: string): boolean {
  if (digitCount(run) < 4) return true;
  const honest = run.match(TIME_DATE_OR_SMALL_AMOUNT) ?? [];
  const count = (mark: RegExp) => honest.filter((token) => mark.test(token)).length;
  return (
    honest.length > 0 &&
    count(/[:\uff1a]/) <= 2 &&
    count(/[/-]/) <= 1 &&
    count(/\./) <= 1 &&
    digitCount(run.replace(TIME_DATE_OR_SMALL_AMOUNT, ' ')) < 4
  );
}

export function mailSummaryText(locale: Locale, message: string): string | null {
  let text = (MESSAGE_START.exec(message)?.[0] ?? '')
    .replace(/[\p{L}\p{N}\p{S}\p{P}]/gu, (char) => {
      const plain = char.normalize('NFKC');
      return plain === '.' || /^[\p{L}\p{N}]+$/u.test(plain) ? plain : char;
    })
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\\]/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .replace(URL_WITH_SCHEME, GONE)
    .replace(WEB_PREFIX_TOKEN, GONE)
    .replace(PERCENT_ENCODED_TOKEN, GONE)
    .replace(DOMAIN_OR_ADDRESS, GONE)
    .replace(DOT_JOINING_WORDS, GONE)
    .replace(MARKDOWN_LINK_TARGET, GONE)
    .replace(ANGLE_TOKEN, GONE)
    .replace(LETTERS_WITH_DIGITS, GONE);
  for (const run of DIGIT_RUNS)
    text = text.replace(run, (digits) => (keepsDigitRun(digits) ? digits : GONE));
  text = text.replace(/…(?:\s*…)+/gu, GONE).trim();
  if (text.replace(/[…\s\p{P}]/gu, '') === '') return null;
  const chars = Array.from(text);
  if (chars.length > MAIL_SUMMARY_MAX_CHARS)
    text = `${chars.slice(0, MAIL_SUMMARY_MAX_CHARS - 1).join('')}${GONE}`;
  return `${serverText(locale, 'mail_summary_prefix')}${text}`;
}
