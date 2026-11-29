import type { DesktopLocalProvider, ProviderRecord } from '@cairn/shared';
import { useEffect, useState } from 'react';
import { localProviderBridge } from '../../desktop-shell.js';
import { useI18n } from '../../i18n/provider.js';
import { toastError } from '../ui/toaster.js';

export function useFoundProviders(): DesktopLocalProvider[] {
  const [found, setFound] = useState<DesktopLocalProvider[]>([]);
  useEffect(() => {
    const bridge = localProviderBridge();
    if (bridge === null) return;
    let mounted = true;
    void bridge.scan().then(
      (rows) => {
        if (mounted) setFound(rows);
      },
      () => {},
    );
    return () => {
      mounted = false;
    };
  }, []);
  return found;
}

export type FoundProviderRow = DesktopLocalProvider & { update: boolean };

export interface FoundProviderImport {
  rows: readonly FoundProviderRow[];
  busy: string | null;
  importRow: (row: FoundProviderRow) => Promise<boolean>;
}

export function useFoundProviderImport({
  teamId,
  providers,
  onImported,
}: {
  teamId: string | undefined;
  providers: readonly ProviderRecord[];
  onImported: (providerId: string, id: string) => Promise<void> | void;
}): FoundProviderImport {
  const { t } = useI18n();
  const found = useFoundProviders();
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const existing = new Set(providers.map((record) => record.providerId));
  const rows = found
    .filter(
      (row) =>
        !handled.has(row.providerId) &&
        (row.state === 'ready' || (row.state === 'key-only' && existing.has(row.providerId))),
    )
    .map((row) => ({ ...row, update: existing.has(row.providerId) }));

  const markHandled = (providerId: string) => setHandled((prev) => new Set(prev).add(providerId));

  const importRow = async (row: FoundProviderRow): Promise<boolean> => {
    const bridge = localProviderBridge();
    if (bridge === null || teamId === undefined || busy !== null) return false;
    setBusy(row.providerId);
    try {
      const results = await bridge.import({ teamId, providerIds: [row.providerId] });
      const result = results.find((entry) => entry.providerId === row.providerId);
      if (result?.status === 'saved') {
        markHandled(row.providerId);
        void onImported(row.providerId, result.id);
        return true;
      }
      if (result?.status === 'unsupported') {
        markHandled(row.providerId);
        toastError(t('Cairn 还不支持导入 {name}', { name: row.label }), null);
      } else if (result?.status === 'missing') {
        markHandled(row.providerId);
        toastError(t('{name} 已不在这台 Mac 上', { name: row.label }), null);
      } else {
        toastError(t('导入 {name} 失败', { name: row.label }), null);
      }
      return false;
    } catch (error) {
      toastError(t('读取本机配置失败'), error);
      return false;
    } finally {
      setBusy(null);
    }
  };

  return { rows, busy, importRow };
}
