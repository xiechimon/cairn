import type {
  AgyAccountUsage,
  AgyAuthStatus,
  AgyFacet,
  AgyInstallation,
  AgyRuntimeInventory,
  AgyUpdateCheck,
} from '../api/oar-runtimes.js';

export type AgyStatusTone = 'normal' | 'quiet' | 'wait' | 'fail';

export interface AgyStatusLine {
  readonly key: 'install' | 'auth' | 'quota' | 'update';
  readonly labelKey: string;
  readonly valueKey: string;
  readonly vars?: Record<string, string | number>;
  /** Raw, already-redacted server reason. Tooltip only, never visible copy. */
  readonly detail?: string;
  readonly tone: AgyStatusTone;
}

export interface AgyRuntimeSummary {
  readonly lines: readonly AgyStatusLine[];
  readonly guidanceKey: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

type AgyLabel = '安装' | '登录' | '配额' | '更新';

const MISSING_KEYS: Record<AgyLabel, { unsupported: string; unavailable: string }> = {
  安装: { unsupported: '安装状态未提供', unavailable: '安装状态暂不可用' },
  登录: { unsupported: '登录状态未提供', unavailable: '登录状态暂不可用' },
  配额: { unsupported: '配额状态未提供', unavailable: '配额暂不可用' },
  更新: { unsupported: '更新状态未提供', unavailable: '更新检查暂不可用' },
};

type AgyFacetMissing = Exclude<AgyFacet<unknown>, { readonly kind: 'ok' }>;

function unavailableKey(facet: AgyFacetMissing, label: AgyLabel): string {
  return facet.kind === 'unsupported'
    ? MISSING_KEYS[label].unsupported
    : MISSING_KEYS[label].unavailable;
}

function installationLine(facet: AgyFacet<AgyInstallation>): AgyStatusLine {
  if (facet.kind !== 'ok')
    return {
      key: 'install',
      labelKey: '安装',
      valueKey: unavailableKey(facet, '安装'),
      detail: facet.reason,
      tone: 'quiet',
    };
  const value = record(facet.value);
  const kind = value?.kind;
  if (kind === 'available') {
    const version =
      typeof value?.version === 'string' && value.version !== '' ? value.version : '版本未知';
    return {
      key: 'install',
      labelKey: '安装',
      valueKey: '已安装 {version}',
      vars: { version },
      tone: 'normal',
    };
  }
  if (kind === 'not_found')
    return { key: 'install', labelKey: '安装', valueKey: '未安装', tone: 'wait' };
  return {
    key: 'install',
    labelKey: '安装',
    valueKey: '安装状态不支持',
    detail: typeof value?.reason === 'string' ? value.reason : undefined,
    tone: 'quiet',
  };
}

function accountLabel(value: unknown): string | null {
  const account = record(value);
  if (account === null) return null;
  for (const key of ['plan', 'method', 'displayName', 'email'] as const) {
    const entry = account[key];
    if (typeof entry === 'string' && entry !== '' && !entry.startsWith('[REDACTED')) return entry;
  }
  return null;
}

function authLine(facet: AgyFacet<AgyAuthStatus>): AgyStatusLine {
  if (facet.kind !== 'ok')
    return {
      key: 'auth',
      labelKey: '登录',
      valueKey: unavailableKey(facet, '登录'),
      detail: facet.reason,
      tone: 'quiet',
    };
  const value = record(facet.value);
  const kind = value?.kind;
  if (kind === 'logged_in') {
    const account = accountLabel(value?.account);
    return account === null
      ? { key: 'auth', labelKey: '登录', valueKey: '已登录', tone: 'normal' }
      : {
          key: 'auth',
          labelKey: '登录',
          valueKey: '已登录（{account}）',
          vars: { account },
          tone: 'normal',
        };
  }
  if (kind === 'logged_out')
    return { key: 'auth', labelKey: '登录', valueKey: '未登录', tone: 'wait' };
  return {
    key: 'auth',
    labelKey: '登录',
    valueKey: '登录状态未知',
    detail: typeof value?.detail === 'string' ? value.detail : undefined,
    tone: 'quiet',
  };
}

function quotaLine(facet: AgyFacet<AgyAccountUsage>): AgyStatusLine {
  if (facet.kind !== 'ok')
    return {
      key: 'quota',
      labelKey: '配额',
      valueKey: unavailableKey(facet, '配额'),
      detail: facet.reason,
      tone: 'quiet',
    };
  const value = record(facet.value);
  if (value?.kind === 'reauth_required')
    return { key: 'quota', labelKey: '配额', valueKey: '需要重新登录', tone: 'wait' };
  if (value?.kind !== 'available')
    return {
      key: 'quota',
      labelKey: '配额',
      valueKey: '配额暂不可用',
      detail: typeof value?.reason === 'string' ? value.reason : undefined,
      tone: 'quiet',
    };
  if (value.rateLimited === true)
    return { key: 'quota', labelKey: '配额', valueKey: '限流中', tone: 'wait' };
  const windows = Array.isArray(value.windows) ? value.windows : [];
  const first = windows.length > 0 ? record(windows[0]) : null;
  const ratio = first?.usedRatio;
  if (first !== null && typeof ratio === 'number' && Number.isFinite(ratio)) {
    const percent = Math.max(0, Math.min(100, Math.round(ratio * 100)));
    const label = typeof first.label === 'string' && first.label !== '' ? first.label : undefined;
    return {
      key: 'quota',
      labelKey: '配额',
      valueKey: '配额：{label} 已用 {percent}%',
      vars: { label: label ?? '默认', percent },
      detail: label,
      tone: 'normal',
    };
  }
  return { key: 'quota', labelKey: '配额', valueKey: '配额可用', tone: 'normal' };
}

function updateLine(facet: AgyFacet<AgyUpdateCheck>): AgyStatusLine {
  if (facet.kind !== 'ok')
    return {
      key: 'update',
      labelKey: '更新',
      valueKey: unavailableKey(facet, '更新'),
      detail: facet.reason,
      tone: 'quiet',
    };
  const value = record(facet.value);
  if (value?.kind !== 'ok')
    return {
      key: 'update',
      labelKey: '更新',
      valueKey: '更新检查暂不可用',
      detail: typeof value?.reason === 'string' ? value.reason : undefined,
      tone: 'quiet',
    };
  if (value.updateAvailable === true) {
    const latest =
      typeof value.latest === 'string' && value.latest !== '' ? value.latest : '新版本';
    return {
      key: 'update',
      labelKey: '更新',
      valueKey: '发现更新 {version}',
      vars: { version: latest },
      tone: 'wait',
    };
  }
  const installed =
    typeof value.installed === 'string' && value.installed !== '' ? value.installed : '版本未知';
  return {
    key: 'update',
    labelKey: '更新',
    valueKey: '已是最新版 {version}',
    vars: { version: installed },
    tone: 'normal',
  };
}

function needsInstall(facet: AgyFacet<AgyInstallation>): boolean {
  if (facet.kind !== 'ok') return true;
  const value = record(facet.value);
  return value?.kind !== 'available';
}

function needsLogin(facet: AgyFacet<AgyAuthStatus>, quota: AgyFacet<AgyAccountUsage>): boolean {
  if (facet.kind === 'ok' && record(facet.value)?.kind === 'logged_in') {
    if (quota.kind === 'ok' && record(quota.value)?.kind === 'reauth_required') return true;
    return false;
  }
  return true;
}

function needsUpgrade(facet: AgyFacet<AgyUpdateCheck>): boolean {
  return facet.kind === 'ok' && record(facet.value)?.updateAvailable === true;
}

/** Pure projection of the redacted server snapshot into t()-ready copy keys.
 *  No facet is ever invented: missing data becomes an explicit quiet line. */
export function summarizeAgyRuntime(inventory: AgyRuntimeInventory | undefined): AgyRuntimeSummary {
  const lines: AgyStatusLine[] =
    inventory === undefined
      ? [
          { key: 'install', labelKey: '安装', valueKey: '安装状态暂不可用', tone: 'quiet' },
          { key: 'auth', labelKey: '登录', valueKey: '登录状态暂不可用', tone: 'quiet' },
          { key: 'quota', labelKey: '配额', valueKey: '配额暂不可用', tone: 'quiet' },
          { key: 'update', labelKey: '更新', valueKey: '更新检查暂不可用', tone: 'quiet' },
        ]
      : [
          installationLine(inventory.installation),
          authLine(inventory.auth),
          quotaLine(inventory.quota),
          updateLine(inventory.update),
        ];

  if (inventory === undefined) return { lines, guidanceKey: '运行时状态暂不可用，稍后重试。' };
  if (needsInstall(inventory.installation))
    return { lines, guidanceKey: '请在运行机安装 AGY 后重试；Cairn 不代为安装。' };
  if (needsLogin(inventory.auth, inventory.quota))
    return { lines, guidanceKey: '请在运行机完成 AGY 登录；Cairn 不代为输入账号。' };
  if (needsUpgrade(inventory.update))
    return { lines, guidanceKey: '请在运行机执行 AGY 升级；Cairn 不代为升级。' };
  return { lines, guidanceKey: '安装、登录与升级均在运行机完成；Cairn 只读取状态。' };
}
