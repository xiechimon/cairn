import type { McpConnectorRecord } from '@cairn/shared';
import { ArrowLeft, Plus, Server } from 'lucide-react';
import type { mapMcpServers } from '../../api/mappers.js';

type LocalMcpRow = ReturnType<typeof mapMcpServers>[number];

import { TOPBAR_PRIMARY_BUTTON } from '../../board/filter-panel.js';
import { SettingsCard } from '../../components/settings-list.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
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

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

/** Layer 3: Custom HTTP MCP connectors and local machine MCP servers. */
export function CustomMcpView({
  customConnectors,
  local,
  onBack,
  onAddServer,
  onManageConnector,
}: {
  customConnectors: readonly McpConnectorRecord[];
  local: readonly LocalMcpRow[];
  onBack: () => void;
  onAddServer: () => void;
  onManageConnector: (connector: McpConnectorRecord) => void;
}) {
  const { t } = useI18n();

  return (
    <div className="mt-2 flex flex-col gap-6" data-testid="connect-apps-custom-mcp-view">
      <div className="flex flex-col gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="h-8 self-start px-2 text-ui text-content-secondary hover:text-foreground"
          data-testid="connect-apps-back-plugins"
        >
          <ArrowLeft aria-hidden className="size-4" />
          {t('← 管理插件与技能')}
        </Button>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="m-0 font-heading text-heading font-semibold text-foreground">
            {t('自定义 MCP')}
          </h2>
          <Button
            type="button"
            className={TOPBAR_PRIMARY_BUTTON}
            onClick={onAddServer}
            data-testid="mcp-add-server"
          >
            <Plus aria-hidden strokeWidth={1.75} className="size-4" />
            {t('添加 MCP 服务器')}
          </Button>
        </div>
      </div>

      <section className="flex flex-col gap-2">
        <h3 className="m-0 text-meta font-medium text-content-secondary">
          {t('远程自定义服务器')}
        </h3>
        <SettingsCard>
          {customConnectors.length === 0 ? (
            <div className="flex items-center justify-between gap-3 px-4 py-4 text-meta text-content-secondary">
              <span>{t('尚未添加自定义 MCP 服务器')}</span>
              <Button type="button" variant="outline" size="sm" onClick={onAddServer}>
                {t('添加 MCP 服务器')}
              </Button>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {customConnectors.map((connector) => (
                <div
                  key={connector.id}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <span
                      aria-hidden
                      className="flex size-8 flex-none items-center justify-center rounded-(--radius-control) border border-border bg-card text-foreground"
                    >
                      <Server className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-ui font-medium text-foreground">
                          {connector.label}
                        </span>
                        {connector.status !== 'connected' && (
                          <Badge variant="outline">{connector.status}</Badge>
                        )}
                      </div>
                      <p className="m-0 truncate text-meta text-content-secondary">
                        {hostOf(connector.url ?? '')}
                      </p>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onManageConnector(connector)}
                    aria-label={t('管理 {name}', { name: connector.label })}
                  >
                    {t('管理')}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </SettingsCard>
      </section>

      {local.length > 0 && (
        <section aria-label={t('本机配置')} className="flex flex-col gap-2">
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
