import { describe, expect, it } from 'vitest';
import { withPreviewCsp } from '../src/board/design/srcdoc.js';

const META_OPEN = '<meta http-equiv="Content-Security-Policy"';

function insertPosition(html: string): number {
  return withPreviewCsp(html).indexOf(META_OPEN);
}

function withoutMeta(html: string): string {
  const out = withPreviewCsp(html);
  const at = out.indexOf(META_OPEN);
  const end = out.indexOf('>', at);
  return out.slice(0, at) + out.slice(end + 1);
}

describe('withPreviewCsp', () => {
  it('puts the CSP meta before document content a fake head tag would otherwise defeat', () => {
    // A `<head>` inside a comment, attribute value or script string is not a real
    // head tag, but a regex injecting after the first match drops the meta into
    // that dead context, so the artifact runs with no CSP at all.
    const attacks = [
      '<!-- <head> --><html><head></head><body><script>1</script></body></html>',
      '<html data-x="<head>"><head></head><body><script>1</script></body></html>',
      '<script>var s="<head>";</script><html><head></head><body><script>1</script></body></html>',
    ];
    for (const html of attacks) {
      const out = withPreviewCsp(html);
      const meta = out.indexOf(META_OPEN);
      expect(meta, `meta missing in ${out.slice(0, 80)}`).toBeGreaterThanOrEqual(0);
      const before = out.slice(0, meta);
      // Only a BOM or a doctype may precede the meta: anything else means the
      // artifact controls the context the meta lands in.
      expect(before.replace(/^\uFEFF/, '').replace(/^\s*<!doctype[^>]*>/i, '')).toBe('');
    }
  });

  it('keeps a leading doctype ahead of the meta', () => {
    const html = '<!doctype html><html><head><title>t</title></head><body>x</body></html>';
    const out = withPreviewCsp(html);
    expect(out.startsWith('<!doctype html>')).toBe(true);
    expect(out.indexOf('<!doctype html>')).toBeLessThan(insertPosition(html));
  });

  it('prepends the meta for a fragment without html or head tags', () => {
    expect(withPreviewCsp('<div>hello</div>').startsWith(META_OPEN)).toBe(true);
  });

  it('only inserts the meta and never rewrites the document itself', () => {
    const samples = [
      '<!doctype html><html><head><title>t</title></head><body><p>hello</p></body></html>',
      '<div>fragment</div>',
      '<!-- <head> --><html><head></head><body>x</body></html>',
      '\uFEFF<!doctype html><html><body>bom</body></html>',
    ];
    for (const html of samples) {
      expect(withoutMeta(html)).toBe(html);
    }
  });

  it('keeps the policy text itself unchanged', () => {
    expect(withPreviewCsp('<div>x</div>')).toContain(
      "default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; script-src 'unsafe-inline'",
    );
  });
});
