(() => {
  if (window.cairnDesktop) return;

  const tauri = () => window.__TAURI__;
  const invoke = (cmd, args = {}) => tauri()?.core?.invoke(cmd, args);
  const listen = (event, cb) => {
    const ev = tauri()?.event;
    if (!ev) return () => {};
    let unlisten = () => {};
    ev.listen(event, (e) => cb(e.payload)).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten();
  };

  window.cairnDesktop = {
    shell: {
      platform: 'darwin',
      arch: 'arm64',
      kind: 'tauri',
      isFullScreen: async () =>
        (await tauri()?.window?.getCurrentWindow()?.isFullscreen()) ?? false,
      setLocale: () => {},
      onFullScreenChange: () => () => {},
    },
    windowControls: {
      setVisible: (visible) => {
        invoke('set_window_controls_visible', { visible: visible === true });
      },
    },
    notify: {
      show: (payload) => {
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(payload?.title ?? 'Cairn', {
            body: payload?.body ?? '',
            tag: payload?.tag,
          });
        }
      },
      dismiss: () => {},
      onFailed: () => () => {},
    },
    presence: {
      state: () => invoke('get_presence_state'),
      subscribe: (listener) => listen('cairn:presence', listener),
    },
    tray: {
      open: () => {},
      setKeepAwake: (mode) => invoke('toggle_keep_awake', { enabled: mode !== 'system' }),
      quit: () => invoke('quit_app'),
    },
    host: {
      getConfig: () => invoke('get_host_config'),
      setConfig: (config) => invoke('set_host_config', { config }),
      switchToLocal: () => invoke('switch_to_local'),
      switchToRemote: (hostUrl, bearerToken) =>
        invoke('switch_to_remote', { hostUrl, bearerToken }),
      relaunch: () => invoke('relaunch_app'),
    },
    update: {
      check: () => invoke('check_for_updates'),
      install: () => invoke('install_update'),
    },
  };
})();
