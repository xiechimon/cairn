import { type Locale, type UiKey, type UiVars, uiText } from '@cairn/shared';
import { requestLocale } from './request-locale.js';

export function t(key: UiKey, vars?: UiVars): string {
  return uiText(requestLocale(), key, vars);
}

export function tx(locale: Locale, key: UiKey, vars?: UiVars): string {
  return uiText(locale, key, vars);
}
