const EN_DICT_KEY = Symbol.for('cairn.enDict');
const EN_LOADING_KEY = Symbol.for('cairn.enDictLoading');

function dictStore(): Record<symbol, unknown> {
  return globalThis as Record<symbol, unknown>;
}

export function registerEnDict(dict: Record<string, string>): void {
  dictStore()[EN_DICT_KEY] = dict;
}

export function hasEnDictLoaded(): boolean {
  return dictStore()[EN_DICT_KEY] != null;
}

export function currentEnDict(): Record<string, string> {
  return (dictStore()[EN_DICT_KEY] as Record<string, string> | undefined) ?? {};
}

export function loadEnDict(): Promise<Record<string, string>> {
  const existing = dictStore()[EN_DICT_KEY] as Record<string, string> | undefined;
  if (existing !== undefined) return Promise.resolve(existing);
  let pending = dictStore()[EN_LOADING_KEY] as Promise<Record<string, string>> | undefined;
  if (pending === undefined) {
    pending = import('./en.js')
      .then((module) => {
        dictStore()[EN_DICT_KEY] = module.EN;
        return module.EN;
      })
      .catch((error) => {
        dictStore()[EN_LOADING_KEY] = undefined;
        throw error;
      });
    dictStore()[EN_LOADING_KEY] = pending;
  }
  return pending;
}
