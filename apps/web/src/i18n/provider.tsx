import type { UserRecord } from '@cairn/shared';
import type { ReactNode } from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { DEMO_MODE } from '../demo/demo-gate.js';
import { useDesktopLocaleSync } from '../desktop-shell.js';
import { safeLocalStorage } from '../safe-storage.js';
import { currentEnDict, hasEnDictLoaded, loadEnDict } from './dict.js';
import {
  applyLocaleLang,
  type Locale,
  localeSyncAction,
  persistLocale,
  readStoredLocale,
  setActiveLocale,
  subscribeLocaleStorage,
} from './locale.js';
import { type TFunc, type TVars, translate } from './translate.js';

interface I18nValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: TFunc;
}

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({
  children,
  initialLocale,
}: {
  children: ReactNode;
  initialLocale?: Locale;
}) {
  const [locale, setLocaleState] = useState<Locale>(
    () => initialLocale ?? readStoredLocale(safeLocalStorage()),
  );
  const [enDict, setEnDict] = useState<Record<string, string>>(() => currentEnDict());
  setActiveLocale(locale);
  useDesktopLocaleSync(locale);
  useEffect(() => {
    if (locale !== 'en' || hasEnDictLoaded()) return;
    let cancelled = false;
    void loadEnDict()
      .then((loaded) => {
        if (!cancelled) setEnDict(loaded);
      })
      .catch((error) => console.debug('cairn: recoverable operation failed', error));
    return () => {
      cancelled = true;
    };
  }, [locale]);
  const applyLocale = useCallback((next: Locale) => {
    persistLocale(next, safeLocalStorage());
    applyLocaleLang(next);
    setActiveLocale(next);
    setLocaleState(next);
  }, []);
  const setLocale = useCallback(
    (next: Locale) => {
      if (next === 'en' && !hasEnDictLoaded()) {
        void loadEnDict()
          .then(setEnDict)
          .catch((error) => console.debug('cairn: recoverable operation failed', error));
      }
      applyLocale(next);
      void api
        .patch('/api/user/me', { locale: next })
        .catch((error) => console.debug('cairn: recoverable operation failed', error));
    },
    [applyLocale],
  );
  useEffect(() => {
    if (initialLocale !== undefined || DEMO_MODE) return;
    let cancelled = false;
    const sync = async () => {
      const me = (await api.get('/api/user/me')) as UserRecord;
      if (cancelled) return;
      const client = readStoredLocale(safeLocalStorage());
      const action = localeSyncAction(me.locale, client);
      if (action === 'adopt' && me.locale != null) applyLocale(me.locale);
      if (action === 'seed' && client !== 'zh') {
        await api.patch('/api/user/me', { locale: client });
      }
    };
    void sync().catch((error) => console.debug('cairn: recoverable operation failed', error));
    return () => {
      cancelled = true;
    };
  }, [applyLocale, initialLocale]);
  useEffect(() => {
    if (initialLocale !== undefined || typeof window === 'undefined') return;
    return subscribeLocaleStorage(
      (next) => {
        applyLocaleLang(next);
        setActiveLocale(next);
        setLocaleState(next);
      },
      window,
      safeLocalStorage(),
    );
  }, [initialLocale]);
  const t = useMemo<TFunc>(
    () => (source: string, vars?: TVars) =>
      translate(locale, hasEnDictLoaded() ? currentEnDict() : enDict, source, vars),
    [locale, enDict],
  );
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (value == null) throw new Error('useI18n() must be used inside <I18nProvider>');
  return value;
}
