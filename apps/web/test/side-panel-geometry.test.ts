import { describe, expect, it } from 'vitest';
import { SIDE_PANEL_PANES, type SidePanelPane } from '../src/board/side-panel-panes.js';
import {
  clampPanelWidth,
  resolveSidePanelLayout,
} from '../src/components/side-panel-width.js';

describe('unified side-panel geometry across all pane kinds', () => {
  const allPanes = Object.keys(SIDE_PANEL_PANES) as SidePanelPane[];

  it('uses the same dragged width across every pane kind when not maximized', () => {
    const dragged = clampPanelWidth(580, 1440);
    for (const pane of allPanes) {
      const layout = resolveSidePanelLayout({
        pane,
        width: dragged,
        wide: true,
        maximized: false,
        focus: 'panel',
        threadBeside: false,
      });
      expect(layout.panelWidth).toBe(580);
      expect(layout.fullWidth).toBe(false);
      expect(layout.chatClass).toBe('');
    }
  });

  it('maximizes and restores consistently for every pane kind', () => {
    for (const pane of allPanes) {
      const maxLayout = resolveSidePanelLayout({
        pane,
        width: 520,
        wide: true,
        maximized: true,
        focus: 'panel',
        threadBeside: false,
      });
      expect(maxLayout.fullWidth).toBe(true);
      expect(maxLayout.chatClass).toBe('hidden');

      const restored = resolveSidePanelLayout({
        pane,
        width: 520,
        wide: true,
        maximized: false,
        focus: 'panel',
        threadBeside: false,
      });
      expect(restored.fullWidth).toBe(false);
      expect(restored.panelWidth).toBe(520);
      expect(restored.chatClass).toBe('');
    }
  });

  it('handles below-1100px artifact focus switching cleanly', () => {
    const focusedPanel = resolveSidePanelLayout({
      pane: 'artifact',
      width: 420,
      wide: false,
      maximized: false,
      focus: 'panel',
      threadBeside: false,
    });
    expect(focusedPanel.fullWidth).toBe(true);
    expect(focusedPanel.chatClass).toBe('hidden');
    expect(focusedPanel.panelHidden).toBe(false);

    const focusedChat = resolveSidePanelLayout({
      pane: 'artifact',
      width: 420,
      wide: false,
      maximized: false,
      focus: 'chat',
      threadBeside: false,
    });
    expect(focusedChat.chatClass).toBe('');
    expect(focusedChat.panelHidden).toBe(true);
  });
});
