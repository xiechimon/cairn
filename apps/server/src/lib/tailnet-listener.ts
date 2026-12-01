import type { Context } from 'hono';

const IDENTITY_LOGIN_HEADER = 'tailscale-user-login';
const IDENTITY_NAME_HEADER = 'tailscale-user-name';
const MAX_IDENTITY_CHARS = 254;

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function identityValue(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (value === undefined || value === '') return null;
  if (value.length > MAX_IDENTITY_CHARS || hasControlCharacter(value)) return null;
  return value;
}

export function hasTailscaleIdentityHeaders(c: Context): boolean {
  return (
    c.req.header(IDENTITY_LOGIN_HEADER) !== undefined ||
    c.req.header(IDENTITY_NAME_HEADER) !== undefined ||
    c.req.header('tailscale-funnel-request') !== undefined
  );
}

export function serveIdentityLoginOf(c: Context): string | null {
  if (c.req.header('tailscale-funnel-request') !== undefined) return null;
  return identityValue(c.req.header(IDENTITY_LOGIN_HEADER));
}
