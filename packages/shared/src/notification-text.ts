import { renderAttachmentTokensToLabels } from './attachment-token.js';

const HEADING_MARKER = /^[ \t]{0,3}#{1,6}[ \t]+/gm;
const LIST_MARKER = /^[ \t]{0,3}(?:[-*+]|\d+\.)[ \t]+/gm;
const QUOTE_MARKER = /^[ \t]{0,3}>[ \t]?/gm;
const BOLD = /\*\*([^*\n]+)\*\*|__([^_\n]+)__/g;
const ATTACHMENT_LINK = /\[([^\]\n]+)\]\(attachment:[^)\s]*\)/g;
const CODE_SPAN = /`([^`\n]+)`/g;
const REFERENCE_LINK = /\[([^\]\n]+)\]\((?:todo|project|agent|skill|machine|schedule):[^)\s]+\)/g;
const TRAILING_SPACE = /[ \t]+\n/g;
const BLANK_LINES = /\n{2,}/g;

export function notificationPlainText(text: string): string {
  return renderAttachmentTokensToLabels(text)
    .replace(ATTACHMENT_LINK, '$1')
    .replace(HEADING_MARKER, '')
    .replace(LIST_MARKER, '')
    .replace(QUOTE_MARKER, '')
    .replace(
      BOLD,
      (_, bold: string | undefined, underline: string | undefined) => bold ?? underline ?? '',
    )
    .replace(CODE_SPAN, '$1')
    .replace(REFERENCE_LINK, '$1')
    .replace(TRAILING_SPACE, '\n')
    .replace(BLANK_LINES, '\n')
    .trim();
}
