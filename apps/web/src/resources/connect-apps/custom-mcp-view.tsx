import type { McpConnectorRecord } from '@cairn/shared';
import { ArrowLeft, Code2, KeyRound, Plus, Server } from 'lucide-react';
import { useApiMutations } from '../../api/hooks.js';
import type { mapMcpServers } from '../../api/mappers.js';

type LocalMcpRow = ReturnType<typeof mapMcpServers>[number];

import { SettingsCard } from '../../components/settings-list.js';
import { toast, toastError } from '../../components/ui/toaster.js';
import { useI18n } from '../../i18n/provider.js';
import type { CustomServerDraft } from '../mcp-connector-dialog.js';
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

const EXAMPLE_URL = 'https://mcp.deepwiki.com/mcp';
const EXAMPLE_JSON_PREVIEW = '{"mcpServers":{"linear":{"url":"https://mcp.linear.app/mcp"}}}';
const EXAMPLE_NAMES = { url: 'DeepWiki', json: 'Linear JSON' } as const;

const EXAMPLE_JSON = JSON.stringify(
  {
    mcpServers: {
      linear: {
        url: 'https://mcp.linear.app/mcp',
        headers: { Authorization: `Bearer ${'${LINEAR_API_KEY}'}` },
      },
    },
  },
  null,
  2,
);

const TACTILE_PILL_CLS =
  'inline-flex h-7 shrink-0 items-center justify-center rounded-full bg-secondary px-3 text-meta font-medium text-foreground select-none hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_8%)] active:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_14%)] disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)';

/** Direct Custom MCP panel: header, configured servers, 2 tryable examples, and Composio key bar. */
export function CustomMcpView({
  live,
  teamId,
  customConnectors,
  local,
  composioConfigured,
  onBack,
  onAddServer,
  onManageConnector,
  onReplaceComposioKey,
}: {
  live: boolean;
  teamId: string | undefined;
  customConnectors: readonly McpConnectorRecord[];
  local: readonly LocalMcpRow[];
  composioConfigured: boolean;
  onBack: () => void;
  onAddServer: (draft?: CustomServerDraft) => void;
  onManageConnector: (connector: McpConnectorRecord) => void;
  onReplaceComposioKey: () => void;
}) {
  const { t } = useI18n();
  const mutations = useApiMutations(teamId);

  const handleRemoveKey = () => {
    if (!live || mutations.deleteComposioKey.isPending) return;
    mutations.deleteComposioKey.mutate(undefined, {
      onSuccess: () => toast.success(t('已移除 Composio 密钥')),
      onError: (err) => toastError(t('移除密钥失败，请重试。'), err),
    });
  };

  return (
    <div className="mt-2 flex flex-col gap-5" data-testid="connect-apps-custom-mcp-view">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBack}
            data-testid="connect-apps-back-apps"
            className="inline-flex h-7 items-center gap-1.5 self-start rounded-full px-2 text-ui font-medium text-content-secondary select-none hover:bg-secondary hover:text-foreground active:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_12%)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)"
          >
            <ArrowLeft aria-hidden className="size-4" />
            {t('应用')}
          </button>

          <button
            type="button"
            onClick={() => onAddServer()}
            data-testid="mcp-add-server"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-foreground px-3.5 text-meta font-medium text-background select-none hover:bg-foreground/90 active:bg-foreground/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)"
          >
            <Plus aria-hidden strokeWidth={1.75} className="size-4" />
            {t('添加 MCP 服务器')}
          </button>
        </div>

        <div className="flex flex-col gap-1">
          <h2 className="m-0 flex items-center gap-2 font-heading text-heading font-semibold text-foreground">
            <Code2 aria-hidden className="size-5 text-content-secondary" />
            <span>{t('自定义 MCP')}</span>
          </h2>
          <p className="m-0 text-ui text-content-secondary">
            {t('通过远程地址、请求头、OAuth 登录或粘贴 JSON 配置添加任意 MCP 服务器。')}
          </p>
        </div>
      </div>

      {customConnectors.length > 0 ? (
        <SettingsCard>
          <div className="divide-y divide-border">
            {customConnectors.map((connector) => (
              <div key={connector.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <span
                    aria-hidden
                    className="flex size-8 flex-none items-center justify-center rounded-(--radius-control) border border-border bg-card text-foreground"
                  >
                    <Server className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-ui font-medium text-foreground">
                      {connector.label}
                    </div>
                    <p className="m-0 truncate text-meta text-content-secondary">
                      {hostOf(connector.url ?? '')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className={TACTILE_PILL_CLS}
                  onClick={() => onManageConnector(connector)}
                  aria-label={t('管理 {name}', { name: connector.label })}
                >
                  {t('管理')}
                </button>
              </div>
            ))}
          </div>
        </SettingsCard>
      ) : (
        <p className="m-0 text-meta text-content-secondary">
          {t('尚未添加自定义服务器，点击右上角添加或试用下方示例。')}
        </p>
      )}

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

      <section
        aria-label={t('快速示例')}
        data-testid="custom-mcp-examples"
        className="flex flex-col gap-2"
      >
        <h3 className="m-0 text-meta font-medium text-content-secondary">{t('快速示例')}</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col justify-between gap-3 rounded-(--radius-card) border border-border bg-card p-3.5">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-ui font-medium text-foreground">{EXAMPLE_NAMES.url}</span>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-caption text-content-secondary">
                  {t('远程 URL')}
                </span>
              </div>
              <p className="m-0 text-meta text-content-secondary">
                {t('公开远程 MCP，免认证直接问答任意 GitHub 仓库')}
              </p>
              <pre
                translate="no"
                className="m-0 truncate rounded-(--radius-compact) bg-secondary px-2.5 py-1.5 font-mono text-caption text-foreground"
              >
                <code translate="no">{EXAMPLE_URL}</code>
              </pre>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="custom-mcp-example-url"
                className={TACTILE_PILL_CLS}
                onClick={() =>
                  onAddServer({
                    label: EXAMPLE_NAMES.url,
                    slug: 'deepwiki',
                    url: EXAMPLE_URL,
                  })
                }
              >
                {t('填入试用')}
              </button>
            </div>
          </div>

          <div className="flex flex-col justify-between gap-3 rounded-(--radius-card) border border-border bg-card p-3.5">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-ui font-medium text-foreground">{EXAMPLE_NAMES.json}</span>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-caption text-content-secondary">
                  {t('粘贴解析')}
                </span>
              </div>
              <p className="m-0 text-meta text-content-secondary">
                {t('粘贴 Claude / Cursor 的 mcpServers 配置，自动识别地址与密钥占位符')}
              </p>
              <pre
                translate="no"
                className="m-0 truncate rounded-(--radius-compact) bg-secondary px-2.5 py-1.5 font-mono text-caption text-foreground"
              >
                <code translate="no">{EXAMPLE_JSON_PREVIEW}</code>
              </pre>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="custom-mcp-example-json"
                className={TACTILE_PILL_CLS}
                onClick={() =>
                  onAddServer({
                    pasteText: EXAMPLE_JSON,
                    autoParse: true,
                  })
                }
              >
                {t('粘贴试用')}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section data-testid="composio-key-section">
        <SettingsCard>
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 items-center gap-3">
              <span
                aria-hidden
                className="flex size-8 flex-none items-center justify-center rounded-(--radius-control) border border-border bg-card text-foreground"
              >
                <KeyRound className="size-4" />
              </span>
              <div className="min-w-0">
                <div className="text-ui font-medium text-foreground">{t('Composio 密钥')}</div>
                <p className="m-0 truncate text-meta text-content-secondary">
                  {composioConfigured
                    ? t('已配置团队 Composio API 密钥')
                    : t('未配置团队 Composio API 密钥')}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" className={TACTILE_PILL_CLS} onClick={onReplaceComposioKey}>
                {composioConfigured ? t('更换密钥') : t('配置密钥')}
              </button>
              {composioConfigured && (
                <button
                  type="button"
                  disabled={mutations.deleteComposioKey.isPending}
                  onClick={handleRemoveKey}
                  className="inline-flex h-7 items-center justify-center rounded-full px-3 text-meta font-medium text-destructive select-none hover:bg-destructive/10 active:bg-destructive/20 disabled:pointer-events-none disabled:opacity-50"
                >
                  {t('移除密钥')}
                </button>
              )}
            </div>
          </div>
        </SettingsCard>
      </section>
    </div>
  );
}
