import { PAGE_PREVIEW_CSP } from '@cairn/shared';
import { buildCommentBridgeScript } from '../../vendor-open-design/comment-bridge.js';
import { buildPreviewSandboxShim } from '../../vendor-open-design/preview-guards.js';
import { buildSnapshotBridgeScript } from '../../vendor-open-design/snapshot-bridge.js';

const BODY_CLOSE = /<\/body\s*>/gi;

const UNVERSIONED_HTML_CSP = `${PAGE_PREVIEW_CSP}; script-src 'unsafe-inline'`;
const PREVIEW_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${UNVERSIONED_HTML_CSP}">`;
const LEADING_DOCTYPE = /^\s*<!doctype[^>]*>/i;

// The meta only guards the preview when the browser parses it as a real element,
// so it must sit ahead of every byte the artifact controls: a `<head>` or `<html>`
// inside a comment, an attribute value or a script string is not a tag, and a
// regex injecting after "the first match" drops the meta into that dead context
// where no CSP applies at all. Inserted before all document content the parser
// hoists the meta into the implied head instead. A leading BOM and doctype keep
// their positions ahead of it so the document mode never changes.
export function withPreviewCsp(html: string): string {
  const bom = html.startsWith('\uFEFF') ? '\uFEFF' : '';
  const rest = bom === '' ? html : html.slice(1);
  const doctype = LEADING_DOCTYPE.exec(rest)?.[0] ?? '';
  return `${bom}${doctype}${PREVIEW_CSP_META}${rest.slice(doctype.length)}`;
}

export function injectBeforeBodyEnd(html: string, payload: string): string {
  let at = -1;
  for (const match of html.matchAll(BODY_CLOSE)) at = match.index;
  return at < 0 ? html + payload : html.slice(0, at) + payload + html.slice(at);
}

export function designSrcdoc(html: string): string {
  return injectBeforeBodyEnd(
    html,
    buildPreviewSandboxShim() + buildCommentBridgeScript() + buildSnapshotBridgeScript(),
  );
}
