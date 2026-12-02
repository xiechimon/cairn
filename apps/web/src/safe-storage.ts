export function safeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function safeSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function safeSetItem(key: string, value: string): void {
  try {
    safeLocalStorage()?.setItem(key, value);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}
