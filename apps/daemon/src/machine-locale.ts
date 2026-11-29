import { type Locale, type UiKey, type UiVars, uiText } from '@cairn/shared';

export type DaemonTextKey = Extract<UiKey, `daemon.${string}`>;

let current: Locale = 'zh';

export function machineLocale(): Locale {
  return current;
}

export function setMachineLocale(locale: Locale | null | undefined): void {
  if (locale === 'zh' || locale === 'en') current = locale;
}

export function daemonText(key: DaemonTextKey, vars?: UiVars): string {
  return uiText(current, key, vars);
}
