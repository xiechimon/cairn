import { beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationOf, sidePanelOpen, storedPaneShown } from '../src/board/app-sidebar.js';
import {
  conversationPanelKey,
  resetSidePanelStoreForTest,
  sidePanelStore,
} from '../src/board/side-panel-store.js';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

const openHere = (search: string) =>
  sidePanelOpen('/app', search, storedPaneShown(conversationOf(search)));

describe('sidebar side-panel check', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', memoryStorage());
    resetSidePanelStoreForTest();
  });

  it('stays open while a project switch drops the pane param before the store restores it', () => {
    sidePanelStore.openPane(conversationPanelKey('proj-b'), 'tasks');
    expect(openHere('?project=proj-b&chat=1')).toBe(true);
    expect(openHere('?project=proj-b&chat=1&pane=tasks')).toBe(true);
  });

  it('counts neither the launcher nor an artifact as an open pane', () => {
    sidePanelStore.openPane(conversationPanelKey('proj-b'), 'tasks');
    expect(openHere('?project=proj-c&chat=1')).toBe(false);
    sidePanelStore.openFile(conversationPanelKey('proj-d'), { key: 'att-1', name: 'main.py' });
    expect(openHere('?project=proj-d&chat=1')).toBe(false);
  });

  it('is closed once the panel is collapsed', () => {
    sidePanelStore.openPane(conversationPanelKey(null), 'tasks');
    sidePanelStore.collapse();
    expect(openHere('')).toBe(false);
  });
});
