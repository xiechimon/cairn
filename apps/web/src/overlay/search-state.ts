import { useEffect, useState } from 'react';
import { useOptionalChiefRoot } from '../chief/chief-root.js';
import { consumeBootSearchShortcut, useKeyCommand } from '../keymap/keymap.js';

export function useSearchState(initialOpen: boolean, initialQuery: string, keys = true) {
  const chiefRoot = useOptionalChiefRoot();
  const blocked = chiefRoot?.backgroundInert === true;
  const keysEnabled = keys && !blocked;
  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState(initialQuery);
  useKeyCommand('search.toggle', () => setOpen((value) => !value), keysEnabled);
  useKeyCommand('search.open', () => setOpen(true), keysEnabled);
  useEffect(() => {
    if (blocked) setOpen(false);
  }, [blocked]);
  useEffect(() => {
    if (keysEnabled && consumeBootSearchShortcut()) {
      setOpen((value) => !value);
    }
  }, [keysEnabled]);
  return { open: blocked ? false : open, setOpen, query, setQuery };
}
