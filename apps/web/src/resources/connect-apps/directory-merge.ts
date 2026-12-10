import {
  type ComposioSnapshotToolkit,
  composioLogoUrl,
  DIRECTORY_CATEGORIES,
  type DirectoryCategory,
  directoryKey,
  FLAGSHIP_APP_ORDER,
  INLINE_DIRECTORY_CATEGORIES,
  MCP_CATALOG,
  type McpCatalogEntry,
  mcpCatalogEntry,
  normalizeDirectoryCategories,
  REMOTE_MCP_DIRECTORY,
} from '@cairn/shared';

export type DirectorySource = 'native' | 'remote' | 'composio';

export interface DirectoryAppItem {
  id: string;
  directoryKey: string;
  name: string;
  description: string;
  categories: DirectoryCategory[];
  source: DirectorySource;
  logoUrl: string | null;
  catalogEntry?: McpCatalogEntry;
  composioSlug?: string;
  flagshipRank: number;
}

export type DirectoryFilterCategory = 'all' | DirectoryCategory;

export const INLINE_CATEGORIES: readonly DirectoryFilterCategory[] = [
  'all',
  ...INLINE_DIRECTORY_CATEGORIES,
];

export const MORE_CATEGORIES: readonly DirectoryCategory[] = DIRECTORY_CATEGORIES.filter(
  (category) => !(INLINE_DIRECTORY_CATEGORIES as readonly string[]).includes(category),
);

export const CATEGORY_LABELS: Record<DirectoryFilterCategory, string> = {
  all: '全部',
  credentials: '密码管理',
  productivity: '效率',
  communication: '沟通',
  design: '设计',
  code: '开发',
  data: '数据',
  sales: '销售',
  marketing: '营销',
  finance: '财务',
  research: '研究',
  support: '客服',
  ai: 'AI',
  other: '其他',
};

const NATIVE_CATEGORIES: Record<string, DirectoryCategory[]> = {
  github: ['code'],
  cloudflare: ['code'],
  linear: ['productivity', 'code'],
  notion: ['productivity'],
  sentry: ['code'],
  supabase: ['code', 'data'],
  context7: ['code', 'research'],
  huggingface: ['ai', 'code'],
};

const SOURCE_PRIORITY: Record<DirectorySource, number> = {
  native: 0,
  remote: 1,
  composio: 2,
};

const FLAGSHIP_RANK_MAP = new Map(FLAGSHIP_APP_ORDER.map((slug, index) => [slug, index]));

function rankOf(key: string, slug?: string): number {
  const byKey = FLAGSHIP_RANK_MAP.get(key);
  if (byKey !== undefined) return byKey;
  if (slug !== undefined) {
    const bySlug = FLAGSHIP_RANK_MAP.get(directoryKey(slug));
    if (bySlug !== undefined) return bySlug;
  }
  return Number.MAX_SAFE_INTEGER;
}

/** Merge Cairn native, remote MCP, and Composio snapshot apps with B1 priority deduplication. */
export function mergeDirectoryApps(
  snapshotToolkits: readonly ComposioSnapshotToolkit[],
): DirectoryAppItem[] {
  const seen = new Set<string>();
  const items: DirectoryAppItem[] = [];

  for (const entry of MCP_CATALOG) {
    const key = directoryKey(entry.name);
    seen.add(key);
    seen.add(directoryKey(entry.id));
    items.push({
      id: entry.id,
      directoryKey: key,
      name: entry.name,
      description: entry.description,
      categories: NATIVE_CATEGORIES[entry.id] ?? ['other'],
      source: 'native',
      logoUrl: null,
      catalogEntry: entry,
      flagshipRank: rankOf(key, entry.id),
    });
  }

  for (const remote of REMOTE_MCP_DIRECTORY) {
    const key = directoryKey(remote.name);
    const idKey = directoryKey(remote.id);
    if (seen.has(key) || seen.has(idKey)) continue;
    seen.add(key);
    seen.add(idKey);
    const entry = mcpCatalogEntry(remote.id);
    items.push({
      id: remote.id,
      directoryKey: key,
      name: remote.name,
      description: remote.description,
      categories: normalizeDirectoryCategories(remote.categories),
      source: 'remote',
      logoUrl: remote.logoUrl,
      ...(entry !== undefined ? { catalogEntry: entry } : {}),
      flagshipRank: rankOf(key, remote.id),
    });
  }

  for (const toolkit of snapshotToolkits) {
    const key = directoryKey(toolkit.name);
    const slugKey = directoryKey(toolkit.slug);
    if (key === '' || seen.has(key) || seen.has(slugKey)) continue;
    seen.add(key);
    seen.add(slugKey);
    items.push({
      id: toolkit.slug,
      directoryKey: key,
      name: toolkit.name,
      description: toolkit.description,
      categories: normalizeDirectoryCategories([toolkit.category, toolkit.name]),
      source: 'composio',
      logoUrl: toolkit.logo ?? composioLogoUrl(toolkit.slug),
      composioSlug: toolkit.slug,
      flagshipRank: rankOf(key, toolkit.slug),
    });
  }

  items.sort((a, b) => {
    if (a.flagshipRank !== b.flagshipRank) return a.flagshipRank - b.flagshipRank;
    if (a.source !== b.source) return SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    return a.name.localeCompare(b.name);
  });

  return items;
}

/** Filter merged directory items by search query and category. */
export function filterDirectoryApps(
  items: readonly DirectoryAppItem[],
  query: string,
  category: DirectoryFilterCategory,
): DirectoryAppItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (category !== 'all' && !item.categories.includes(category)) return false;
    if (q === '') return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q)
    );
  });
}
