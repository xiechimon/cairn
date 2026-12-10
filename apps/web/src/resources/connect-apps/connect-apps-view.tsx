import type { DirectoryCategory, McpCatalogEntry, McpConnectorRecord } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, Code2, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { mapMcpServers } from '../../api/mappers.js';

type LocalMcpRow = ReturnType<typeof mapMcpServers>[number];

import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover.js';
import { RingSpinner } from '../../components/ui/ring-spinner.js';
import { useI18n } from '../../i18n/provider.js';
import {
  ResourceList,
  ResourceRow,
  RowDesc,
  RowLine,
  RowMeta,
  RowText,
  RowTitle,
} from '../parts.js';
import { AppTile } from './app-tile.js';
import {
  CATEGORY_LABELS,
  type DirectoryAppItem,
  type DirectoryFilterCategory,
  filterDirectoryApps,
  INLINE_CATEGORIES,
  MORE_CATEGORIES,
} from './directory-merge.js';

const PAGE_SIZE = 40;

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

function connectorStatusBadge(
  t: (text: string) => string,
  status: McpConnectorRecord['status'],
): { label: string; variant: 'secondary' | 'destructive' | 'outline' } | null {
  if (status === 'needs_auth') return { label: t('需要重新授权'), variant: 'outline' };
  if (status === 'error') return { label: t('无法连接'), variant: 'destructive' };
  if (status === 'unchecked') return { label: t('未检查'), variant: 'secondary' };
  return null;
}

function findConnectedRecord(
  item: DirectoryAppItem,
  connectors: readonly McpConnectorRecord[],
): McpConnectorRecord | undefined {
  if (item.source === 'composio' && item.composioSlug !== undefined) {
    return connectors.find(
      (c) =>
        (c.catalogId === 'composio' && c.slug === item.composioSlug) ||
        c.slug === `composio-${item.composioSlug}`,
    );
  }
  return connectors.find((c) => c.catalogId === item.id);
}

/** Layer 1: Connect Apps directory view with search, categories, connected list, and 2-col grid. */
export function ConnectAppsView({
  items,
  connectors,
  local,
  authorizing,
  onConnectCatalog,
  onConnectComposio,
  onManageConnector,
  onOpenPlugins,
}: {
  items: readonly DirectoryAppItem[];
  connectors: readonly McpConnectorRecord[];
  local: readonly LocalMcpRow[];
  authorizing: string | null;
  onConnectCatalog: (entry: McpCatalogEntry) => void;
  onConnectComposio: (item: DirectoryAppItem) => void;
  onManageConnector: (connector: McpConnectorRecord) => void;
  onOpenPlugins: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<DirectoryFilterCategory>('all');
  const [moreOpen, setMoreOpen] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

  const filtered = useMemo(
    () =>
      filterDirectoryApps(items, query, category).filter(
        (item) => findConnectedRecord(item, connectors) === undefined,
      ),
    [items, query, category, connectors],
  );
  const visibleItems = useMemo(() => filtered.slice(0, visibleLimit), [filtered, visibleLimit]);
  const hasMore = filtered.length > visibleLimit;
  const isMoreActive = (MORE_CATEGORIES as readonly string[]).includes(category);

  const handleSelectCategory = (next: DirectoryFilterCategory) => {
    setCategory(next);
    setVisibleLimit(PAGE_SIZE);
    setMoreOpen(false);
  };

  return (
    <div className="mt-2 flex flex-col gap-5" data-testid="connect-apps-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="m-0 font-heading text-heading font-semibold text-foreground">
            {t('连接应用')}
          </h2>
          <Badge variant="secondary" className="tabular-nums">
            {t('{count} 个已连接', { count: String(connectors.length) })}
          </Badge>
        </div>

        <div
          role="tablist"
          aria-label={t('视图切换')}
          className="inline-flex items-center rounded-(--radius-control) bg-secondary p-0.5"
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            role="tab"
            aria-selected="true"
            data-testid="connect-apps-view-apps"
            className="h-7 rounded-(--radius-compact) bg-card px-3 text-ui font-medium text-foreground shadow-xs hover:bg-card"
          >
            {t('应用')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            role="tab"
            aria-selected="false"
            data-testid="connect-apps-view-plugins"
            aria-label={t('管理插件与技能')}
            className="h-7 rounded-(--radius-compact) px-2.5 text-ui text-content-secondary hover:text-foreground"
            onClick={onOpenPlugins}
          >
            <Code2 aria-hidden className="size-4" />
          </Button>
        </div>
      </div>

      <div className="relative">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-content-tertiary"
        />
        <Input
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setVisibleLimit(PAGE_SIZE);
          }}
          placeholder={t('搜索应用与技能…')}
          aria-label={t('搜索应用与技能…')}
          data-testid="connect-apps-search"
          className="pl-9"
        />
      </div>

      <div className="flex flex-wrap items-center gap-1.5" data-testid="connect-apps-categories">
        {INLINE_CATEGORIES.map((cat) => {
          const active = category === cat;
          return (
            <Button
              key={cat}
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={active}
              onClick={() => handleSelectCategory(cat)}
              className={cn(
                'h-7 rounded-full px-3 text-caption font-medium transition-colors',
                active
                  ? 'bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground'
                  : 'bg-secondary text-content-secondary hover:bg-hover hover:text-foreground',
              )}
            >
              {t(CATEGORY_LABELS[cat])}
            </Button>
          );
        })}

        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={isMoreActive}
                data-testid="connect-apps-category-more"
                className={cn(
                  'h-7 gap-1 rounded-full px-3 text-caption font-medium transition-colors',
                  isMoreActive
                    ? 'bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground'
                    : 'bg-secondary text-content-secondary hover:bg-hover hover:text-foreground',
                )}
              >
                <span>
                  {isMoreActive ? t(CATEGORY_LABELS[category as DirectoryCategory]) : t('更多')}
                </span>
                <ChevronDown aria-hidden className="size-3.5" />
              </Button>
            }
          />
          <PopoverContent align="start" className="w-56 p-2">
            <div className="grid grid-cols-2 gap-1">
              {MORE_CATEGORIES.map((cat) => {
                const active = category === cat;
                return (
                  <Button
                    key={cat}
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => handleSelectCategory(cat)}
                    className={cn(
                      'h-8 justify-start rounded-(--radius-menu-item) px-2.5 text-ui font-normal',
                      active
                        ? 'bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground'
                        : 'text-foreground hover:bg-menu-hover',
                    )}
                  >
                    {t(CATEGORY_LABELS[cat])}
                  </Button>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {connectors.length > 0 && (
        <section
          aria-label={t('已接入')}
          data-testid="mcp-connected"
          className="flex flex-col gap-2"
        >
          <h3 className="m-0 text-meta font-medium text-content-secondary">{t('已接入')}</h3>
          <div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
            {connectors.map((record) => {
              const matched = items.find(
                (i) =>
                  i.id === record.catalogId ||
                  (record.catalogId === 'composio' && i.composioSlug === record.slug),
              );
              const badge = connectorStatusBadge(t, record.status);
              return (
                <div
                  key={record.id}
                  data-connector-card=""
                  className="flex h-16 items-center gap-3 rounded-(--radius-control) px-2 transition-colors hover:bg-hover"
                >
                  <AppTile
                    name={record.label}
                    catalogId={record.catalogId}
                    logoUrl={matched?.logoUrl ?? null}
                    isNative={matched?.source === 'native'}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-ui font-medium text-foreground">
                        {record.label}
                      </span>
                      {badge !== null && (
                        <Badge variant={badge.variant} className="shrink-0">
                          {badge.label}
                        </Badge>
                      )}
                    </div>
                    <p className="m-0 truncate text-meta text-content-secondary">
                      {matched !== undefined
                        ? matched.source === 'native'
                          ? t(matched.description)
                          : matched.description
                        : hostOf(record.url ?? '')}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onManageConnector(record)}
                    aria-label={t('管理 {name}', { name: record.label })}
                  >
                    {t('管理')}
                  </Button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section aria-label={t('可接入')} className="flex flex-col gap-2">
        <div data-testid="mcp-catalog" className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
          {visibleItems.map((item) => {
            const connected = findConnectedRecord(item, connectors);
            const isBusy = authorizing === item.id;
            return (
              <div
                key={`${item.source}:${item.id}`}
                data-connector-card=""
                className="flex h-16 items-center gap-3 rounded-(--radius-control) px-2 transition-colors hover:bg-hover"
              >
                <AppTile
                  name={item.name}
                  catalogId={item.source === 'native' ? item.id : null}
                  logoUrl={item.logoUrl}
                  isNative={item.source === 'native'}
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-ui font-medium text-foreground">{item.name}</div>
                  <p className="m-0 truncate text-meta text-content-secondary">
                    {item.source === 'native' ? t(item.description) : item.description}
                  </p>
                </div>
                {connected !== undefined ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onManageConnector(connected)}
                    aria-label={t('管理 {name}', { name: connected.label })}
                  >
                    {t('管理')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isBusy}
                    aria-busy={isBusy ? 'true' : undefined}
                    onClick={() => {
                      if (item.catalogEntry !== undefined) {
                        onConnectCatalog(item.catalogEntry);
                      } else {
                        onConnectComposio(item);
                      }
                    }}
                    aria-label={t('接入 {name}', { name: item.name })}
                  >
                    {isBusy ? (
                      <span className="relative inline-flex items-center justify-center">
                        <span className="invisible">{t('接入')}</span>
                        <RingSpinner className="absolute size-3.5" aria-hidden />
                        <span className="sr-only">{t('正在准备…')}</span>
                      </span>
                    ) : (
                      t('接入')
                    )}
                  </Button>
                )}
              </div>
            );
          })}
        </div>

        {filtered.length === 0 && (
          <p
            className="py-8 text-center text-ui text-content-secondary"
            data-testid="connect-apps-empty"
          >
            {t('没有找到匹配的应用')}
          </p>
        )}

        {hasMore && (
          <div className="flex justify-center pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
              data-testid="connect-apps-show-more"
            >
              {t('显示更多')}
            </Button>
          </div>
        )}
      </section>

      {local.length > 0 && (
        <section aria-label={t('本机配置')} data-testid="mcp-local" className="flex flex-col gap-2">
          <h3 className="m-0 text-meta font-medium text-content-secondary">{t('本机配置')}</h3>
          <ResourceList className="mt-0">
            {local.map((server) => (
              <ResourceRow mcp key={server.name}>
                <RowText>
                  <RowLine>
                    <RowTitle>{server.name}</RowTitle>
                    <RowMeta>{t(server.kind)}</RowMeta>
                  </RowLine>
                  <RowDesc>{server.url}</RowDesc>
                </RowText>
                <RowMeta>{t(server.ago)}</RowMeta>
              </ResourceRow>
            ))}
          </ResourceList>
        </section>
      )}
    </div>
  );
}
