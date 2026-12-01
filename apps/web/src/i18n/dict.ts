let cachedEnDict: Record<string, string> | null = null;
let loadingPromise: Promise<Record<string, string>> | null = null;

export function registerEnDict(dict: Record<string, string>): void {
  cachedEnDict = dict;
}

export function hasEnDictLoaded(): boolean {
  return cachedEnDict !== null;
}

export function currentEnDict(): Record<string, string> {
  return cachedEnDict ?? {};
}

export function loadEnDict(): Promise<Record<string, string>> {
  if (cachedEnDict !== null) return Promise.resolve(cachedEnDict);
  if (loadingPromise === null) {
    loadingPromise = import('./en.js')
      .then((module) => {
        cachedEnDict = module.EN;
        return module.EN;
      })
      .catch((error) => {
        loadingPromise = null;
        throw error;
      });
  }
  return loadingPromise;
}
