import type { RemoteVersionState } from '@cairn/shared';
import { useEffect, useState } from 'react';
import { toast } from '../components/ui/toaster.js';
import { desktopUpdates } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';

const REMOTE_UPDATE_TOAST_ID = 'cairn-remote-update';
const QUIET_TOAST_DURATION_MS = 5_000;
const closedToastKeys = new Set<string>();
let activeToastKey: string | null = null;
let activeToastId: string | null = null;

export function formatServerVersion(
  version: string | null,
  commit: string | null,
  t: TFunc,
): string {
  const shortCommit = commit === null ? null : commit.slice(0, 7);
  if (version === null) {
    return shortCommit === null ? t('未知版本') : t('开发版 · {commit}', { commit: shortCommit });
  }
  return shortCommit === null ? version : `${version} · ${shortCommit}`;
}

export interface RemoteUpdatePresentation {
  message: string;
  tone: 'quiet' | 'error';
  actionLabel: string | null;
}

export function remoteUpdatePresentation(
  state: RemoteVersionState,
  t: TFunc,
): RemoteUpdatePresentation | null {
  const target = state.targetVersion ?? state.appVersion;
  if (state.phase === 'updating') {
    if (state.updaterState === 'waiting-idle') {
      return {
        message: t('远程主机正忙，空闲后会自动更新到 {version}。', { version: target }),
        tone: 'quiet',
        actionLabel: null,
      };
    }
    if (state.updaterState === 'downloading' && state.percent !== null) {
      return {
        message: t('正在把远程主机更新到 {version}（{percent}%）。', {
          version: target,
          percent: Math.round(state.percent),
        }),
        tone: 'quiet',
        actionLabel: null,
      };
    }
    return {
      message: t('正在把远程主机更新到 {version}。', { version: target }),
      tone: 'quiet',
      actionLabel: null,
    };
  }
  if (state.phase === 'restarting' || state.phase === 'reloading') {
    return { message: t('远程主机正在重启。'), tone: 'quiet', actionLabel: null };
  }
  if (state.rollbackNotice != null) {
    return {
      message: t('远程主机 {failed} 未能启动，Cairn 已恢复到 {restored}。', {
        failed: state.rollbackNotice.failedVersion,
        restored: state.rollbackNotice.restoredVersion,
      }),
      tone: 'error',
      actionLabel: t('重试'),
    };
  }
  if (state.phase === 'old-server') {
    return {
      message: t('这台远程主机版本较旧，无法自动更新，请在该电脑上更新 Cairn。'),
      tone: 'error',
      actionLabel: t('重新检查'),
    };
  }
  if (state.phase === 'unsupported') {
    return {
      message: t('这台远程主机无法自动更新，请在该电脑上手动更新 Cairn。'),
      tone: 'error',
      actionLabel: t('重新检查'),
    };
  }
  if (state.phase === 'failed') {
    if (state.reason === 'offline') {
      return {
        message: t('远程主机无法连接更新服务，请稍后重试。'),
        tone: 'error',
        actionLabel: t('重试'),
      };
    }
    if (state.reason === 'no-release') {
      return {
        message: t('远程主机尚无可用的新版本。'),
        tone: 'error',
        actionLabel: t('重新检查'),
      };
    }
    return {
      message: t('远程主机未能完成更新。'),
      tone: 'error',
      actionLabel: t('重试'),
    };
  }
  return null;
}

export function remoteUpdateToastKey(state: RemoteVersionState): string {
  return JSON.stringify([
    state.phase,
    state.updaterState,
    state.targetVersion,
    state.reason,
    state.rollbackNotice?.failedVersion ?? null,
    state.rollbackNotice?.restoredVersion ?? null,
  ]);
}

export function RemoteUpdateToasts() {
  const { t } = useI18n();
  const [bridge] = useState(desktopUpdates);
  const [state, setState] = useState<RemoteVersionState | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.cairnRemoteBar = 'mounted';
    document.querySelector('[data-cairn-remote-fallback]')?.remove();
    return () => {
      delete root.dataset.cairnRemoteBar;
    };
  }, []);

  useEffect(() => {
    if (
      bridge === null ||
      typeof bridge.remoteState !== 'function' ||
      typeof bridge.subscribeRemote !== 'function'
    ) {
      return;
    }
    let active = true;
    void bridge.remoteState().then((initial) => {
      if (active) setState(initial);
    });
    const unsubscribe = bridge.subscribeRemote((next) => setState(next));
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  const presentation =
    bridge === null || state === null ? null : remoteUpdatePresentation(state, t);
  const message = presentation?.message ?? null;
  const tone = presentation?.tone ?? null;
  const actionLabel = presentation?.actionLabel ?? null;

  useEffect(() => {
    if (state === null || message === null || tone === null) {
      activeToastKey = null;
      closedToastKeys.clear();
      if (activeToastId !== null) toast.dismiss(activeToastId);
      activeToastId = null;
      return;
    }
    const key = remoteUpdateToastKey(state);
    const id = `${REMOTE_UPDATE_TOAST_ID}:${key}`;
    if (activeToastId !== null && activeToastId !== id) toast.dismiss(activeToastId);
    if (activeToastKey !== key) closedToastKeys.clear();
    activeToastKey = key;
    activeToastId = id;
    if (closedToastKeys.has(key)) return;
    const close = () => {
      if (activeToastKey === key) closedToastKeys.add(key);
    };
    const data = {
      id,
      duration: tone === 'error' ? Number.POSITIVE_INFINITY : QUIET_TOAST_DURATION_MS,
      onDismiss: close,
      onAutoClose: close,
      ...(actionLabel === null
        ? {}
        : {
            action: {
              label: actionLabel,
              onClick: () => void bridge?.retryRemote?.(),
            },
          }),
    };
    if (tone === 'error') toast.error(message, data);
    else toast.info(message, data);
  }, [state, message, tone, actionLabel, bridge]);

  return null;
}
