import { AsyncLocalStorage } from 'node:async_hooks';
import type { Locale } from '@cairn/shared';

const storage = new AsyncLocalStorage<Locale>();

export function runWithLocale<T>(locale: Locale, run: () => T): T {
  return storage.run(locale, run);
}

export function requestLocale(): Locale {
  return storage.getStore() ?? 'zh';
}
