import type { ScreenRefusalKind } from '@cairn/shared';

export class ScreenUnavailable extends Error {
  constructor(
    readonly reason: string,
    readonly kind: ScreenRefusalKind = 'other',
  ) {
    super(reason);
    this.name = 'ScreenUnavailable';
  }
}

const SHARED_LIBRARY = /error while loading shared libraries: ([^:\s]+)/;

export function explainHelperExit(options: {
  stderr: string;
  state?: { state: string; detail?: string } | undefined;
  spawnError?: Error | undefined;
}): string {
  const library = SHARED_LIBRARY.exec(options.stderr)?.[1];
  if (library !== undefined) {
    return `Screen sharing needs the system library ${library}, which is not installed on this computer`;
  }
  if (options.spawnError !== undefined) {
    return `The screen helper could not start (${options.spawnError.message})`;
  }
  const { state } = options;
  if (state?.state === 'no-permission') {
    return state.detail === undefined || state.detail === ''
      ? 'Cairn is not allowed to record this computer’s screen'
      : `Cairn is not allowed to use this computer’s screen: ${state.detail}`;
  }
  if (state?.state === 'locked') return 'This computer’s screen is locked';
  if (state?.state === 'stopped' && state.detail !== undefined && state.detail !== '') {
    return `This computer has no screen to share: ${state.detail}`;
  }
  return 'The screen helper stopped before it could show this computer’s screen';
}

export function helperExitKind(state: { state: string } | undefined): ScreenRefusalKind {
  if (state?.state === 'no-permission') return 'no-permission';
  if (state?.state === 'locked') return 'locked';
  return 'other';
}
