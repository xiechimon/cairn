import type { DesktopLocalProvider, ProviderRecord } from '@cairn/shared';
import { useState } from 'react';
import { localProviderBridge } from '../../desktop-shell.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { SettingsCard, SettingsRow } from '../settings-list.js';
import { Button } from '../ui/button.js';
import { RingSpinner } from '../ui/ring-spinner.js';
import { toastError } from '../ui/toaster.js';
import { useFoundProviders } from './found-providers.js';

function sourceLabel(source: DesktopLocalProvider['source'], t: TFunc): string {
  return source === 'opencode' ? t('来自 OpenCode') : t('来自 Pi');
}

export function LocalProviderImport({
  teamId,
  providers,
  onImported,
}: {
  teamId: string | undefined;
  providers: readonly ProviderRecord[];
  onImported: (providerId: string, id: string) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const found = useFoundProviders();
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const existing = new Map(providers.map((record) => [record.providerId, record]));
  const rows = found.filter((row) => !handled.has(row.providerId));
  const actionable = rows.filter(
    (row) => row.state === 'ready' || (row.state === 'key-only' && existing.has(row.providerId)),
  );
  const skipped = rows.filter(
    (row) =>
      row.state === 'unsupported' || (row.state === 'key-only' && !existing.has(row.providerId)),
  );
  const visible = [...actionable, ...skipped];
  if (visible.length === 0) return null;

  const markHandled = (providerId: string) => setHandled((prev) => new Set(prev).add(providerId));

  const importRow = async (row: DesktopLocalProvider) => {
    const bridge = localProviderBridge();
    if (bridge === null || teamId === undefined || busy !== null) return;
    setBusy(row.providerId);
    try {
      const results = await bridge.import({ teamId, providerIds: [row.providerId] });
      const result = results.find((entry) => entry.providerId === row.providerId);
      if (result?.status === 'saved') {
        markHandled(row.providerId);
        await onImported(row.providerId, result.id);
      } else if (result?.status === 'unsupported') {
        markHandled(row.providerId);
        toastError(t('Cairn 还不支持导入 {name}', { name: row.label }), null);
      } else if (result?.status === 'missing') {
        markHandled(row.providerId);
        toastError(t('{name} 已不在这台 Mac 上', { name: row.label }), null);
      } else {
        toastError(t('导入 {name} 失败', { name: row.label }), null);
      }
    } catch (error) {
      toastError(t('读取本机配置失败'), error);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-testid="local-provider-found">
      <SettingsCard>
        <div className="px-4 py-3 text-meta text-content-secondary">
          {t('在这台 Mac 上找到 {n} 个服务商', { n: visible.length })}
        </div>
        {visible.map((row) => {
          const importable = actionable.includes(row);
          const update = existing.has(row.providerId);
          return (
            <SettingsRow
              key={row.providerId}
              testId={`local-provider-row-${row.providerId}`}
              label={`${row.label} · ${sourceLabel(row.source, t)}`}
            >
              {importable ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={`local-provider-import-${row.providerId}`}
                  disabled={busy !== null}
                  onClick={() => void importRow(row)}
                >
                  {busy === row.providerId && <RingSpinner data-icon="inline-start" />}
                  {busy === row.providerId ? t('导入中…') : update ? t('更新密钥') : t('导入')}
                </Button>
              ) : (
                <span className="text-meta text-content-tertiary">{t('还不支持')}</span>
              )}
            </SettingsRow>
          );
        })}
      </SettingsCard>
    </div>
  );
}
