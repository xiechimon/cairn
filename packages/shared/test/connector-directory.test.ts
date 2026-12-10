import { describe, expect, it } from 'vitest';
import {
  COMPOSIO_API_KEY_SECRET,
  COMPOSIO_CATALOG_ID,
  composioAuthorizeResponseSchema,
  composioConnectBodySchema,
  composioKeyBodySchema,
  composioLogoUrl,
  composioToolkitSlugSchema,
  DIRECTORY_CATEGORIES,
  directoryKey,
  FLAGSHIP_APP_ORDER,
  INLINE_DIRECTORY_CATEGORIES,
  isComposioSecretName,
  isDaemonReadSecretName,
  MCP_CATALOG,
  MCP_CONNECTOR_AUTH_KINDS,
  mcpCatalogEntry,
  normalizeDirectoryCategories,
  normalizeDirectoryCategory,
  REMOTE_MCP_DIRECTORY,
} from '../src/index.js';

describe('connector-directory', () => {
  it('loads 60+ unique vendor remote MCP entries with valid categories and URLs', () => {
    expect(REMOTE_MCP_DIRECTORY.length).toBeGreaterThanOrEqual(60);
    const seenKeys = new Set<string>();
    const validCategories = new Set<string>(DIRECTORY_CATEGORIES);
    for (const app of REMOTE_MCP_DIRECTORY) {
      expect(app.id.length).toBeGreaterThan(0);
      expect(app.name.length).toBeGreaterThan(0);
      expect(app.url.startsWith('https://')).toBe(true);
      expect(['oauth', 'none']).toContain(app.auth);
      expect(app.categories.length).toBeGreaterThan(0);
      for (const cat of app.categories) {
        expect(validCategories.has(cat)).toBe(true);
      }
      const key = directoryKey(app.name);
      expect(seenKeys.has(key)).toBe(false);
      seenKeys.add(key);
    }
  });

  it('keeps native MCP_CATALOG unchanged and resolves remote MCP entries via mcpCatalogEntry', () => {
    expect(MCP_CATALOG).toHaveLength(8);
    const nativeGithub = mcpCatalogEntry('github');
    expect(nativeGithub?.auth).toContain('github-app');
    expect(nativeGithub?.options.length).toBeGreaterThan(0);

    const stripe = mcpCatalogEntry('stripe');
    expect(stripe).toBeDefined();
    expect(stripe?.url).toBe('https://mcp.stripe.com');
    expect(stripe?.auth).toEqual(['oauth']);
    expect(stripe?.docsUrl).toBe('https://stripe.com');
    expect(stripe?.options).toEqual([]);

    const exa = mcpCatalogEntry('exa');
    expect(exa).toBeDefined();
    expect(exa?.auth).toEqual(['none']);

    expect(mcpCatalogEntry('does-not-exist-xyz')).toBeUndefined();
  });

  it('normalizes directory keys, categories, and logo URLs', () => {
    expect(directoryKey('Google Calendar')).toBe('googlecalendar');
    expect(directoryKey('monday.com')).toBe('mondaycom');
    expect(normalizeDirectoryCategory('project management')).toBe('productivity');
    expect(normalizeDirectoryCategory('developer monitoring')).toBe('code');
    expect(normalizeDirectoryCategory('payments')).toBe('finance');
    expect(normalizeDirectoryCategory('unknown-thing')).toBe('other');
    expect(normalizeDirectoryCategories(['project', 'management'])).toEqual(['productivity']);
    expect(normalizeDirectoryCategories(undefined)).toEqual(['other']);
    expect(composioLogoUrl('google_calendar')).toBe(
      'https://logos.composio.dev/api/google_calendar',
    );
    expect(INLINE_DIRECTORY_CATEGORIES).toEqual([
      'credentials',
      'productivity',
      'communication',
      'design',
      'code',
    ]);
    expect(FLAGSHIP_APP_ORDER[0]).toBe('gmail');
  });
});

describe('composio contracts and secret guards', () => {
  it('identifies composio secrets with Unicode/whitespace folding', () => {
    expect(COMPOSIO_API_KEY_SECRET).toBe('composio.api-key');
    expect(isComposioSecretName(COMPOSIO_API_KEY_SECRET)).toBe(true);
    expect(isComposioSecretName(' COMPOSIO.api-key ')).toBe(true);
    expect(isComposioSecretName('OPENAI_API_KEY')).toBe(false);
    expect(isDaemonReadSecretName(COMPOSIO_API_KEY_SECRET)).toBe(true);
  });

  it('validates composio schemas and auth kind', () => {
    expect(COMPOSIO_CATALOG_ID).toBe('composio');
    expect(MCP_CONNECTOR_AUTH_KINDS).toContain('composio');
    expect(composioToolkitSlugSchema.safeParse('google_calendar').success).toBe(true);
    expect(composioToolkitSlugSchema.safeParse('bad__slug').success).toBe(false);

    expect(composioKeyBodySchema.safeParse({ apiKey: 'aaaaaaaa' }).success).toBe(true);
    expect(composioKeyBodySchema.safeParse({ apiKey: 'short' }).success).toBe(false);

    expect(
      composioConnectBodySchema.safeParse({ slug: 'gmail', label: 'Work Gmail' }).success,
    ).toBe(true);

    const parsed = composioAuthorizeResponseSchema.safeParse({
      status: 'redirect',
      authorizationUrl: 'https://backend.composio.dev/auth',
      connector: {
        id: '01234567-89ab-cdef-0123-456789abcdef',
        teamId: 'team-1',
        slug: 'gmail',
        label: 'Gmail',
        catalogId: 'composio',
        transport: 'http',
        url: null,
        headerNames: [],
        authKind: 'composio',
        account: null,
        status: 'needs_auth',
        statusReason: null,
        toolCount: null,
        checkedAt: null,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      },
    });
    expect(parsed.success).toBe(true);
  });
});
