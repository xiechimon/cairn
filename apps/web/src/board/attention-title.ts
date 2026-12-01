import { useEffect } from 'react';
import type { TFunc } from '../i18n/translate.js';

const BASE_TITLE = 'Cairn';

export function attentionTitle(count: number, pageLabel?: string | null): string {
  const suffix =
    pageLabel != null && pageLabel !== '' ? `${pageLabel} · ${BASE_TITLE}` : BASE_TITLE;
  return Number.isFinite(count) && count > 0 ? `(${Math.floor(count)}) ${suffix}` : suffix;
}

export function routeTitleLabel(
  pathname: string,
  _search: string,
  projectName: string | null,
  t: TFunc,
): string | null {
  if (pathname.startsWith('/app/settings')) return t('设置');
  if (pathname === '/app/usage') return t('用量');
  if (pathname === '/app/project/new') return t('新建项目');
  if (/^\/app\/project\/[^/]+\/settings$/.test(pathname)) return projectName ?? t('项目设置');
  return projectName;
}

export function useAttentionTitle(count: number, pageLabel?: string | null): void {
  useEffect(() => {
    document.title = attentionTitle(count, pageLabel);
    return () => {
      document.title = BASE_TITLE;
    };
  }, [count, pageLabel]);
}
