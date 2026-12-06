import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  mobileNewProjectHref,
  shouldShowMobileEmptyNewProject,
} from '../src/board/mobile-shell-model.js';

describe('UI-12 mobile shell polish, empty-home CTA, and 44px settings tabs', () => {
  test('only shows mobile empty-home New Project CTA on narrow empty Coordinator home and preserves scenario search', () => {
    expect(
      shouldShowMobileEmptyNewProject({
        narrow: true,
        fallbackOnly: true,
        setupEmpty: false,
        projectId: null,
        archived: false,
        shownProjectsCount: 0,
      }),
    ).toBe(true);

    expect(
      shouldShowMobileEmptyNewProject({
        narrow: false,
        fallbackOnly: true,
        setupEmpty: false,
        projectId: null,
        archived: false,
        shownProjectsCount: 0,
      }),
    ).toBe(false);

    expect(
      shouldShowMobileEmptyNewProject({
        narrow: true,
        fallbackOnly: true,
        setupEmpty: false,
        projectId: null,
        archived: false,
        shownProjectsCount: 2,
      }),
    ).toBe(false);

    expect(mobileNewProjectHref('?scenario=home-c-empty&project=p1&chat=1')).toEqual({
      pathname: '/app/project/new',
      search: '?scenario=home-c-empty',
    });
  });

  test('removes duplicate mobile top-right tasks button, adds 44px settings tabs, and updates C13 spec', () => {
    const narrowSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/narrow-chrome.tsx'),
      'utf8',
    );
    expect(narrowSrc).not.toContain('tasks-toggle');
    expect(narrowSrc).not.toContain('NeedsYouCount');
    expect(narrowSrc).toContain('channel-identity');

    const homeSrc = readFileSync(resolve(import.meta.dirname, '../src/board/home-c.tsx'), 'utf8');
    expect(homeSrc).toContain('shouldShowMobileEmptyNewProject');
    expect(homeSrc).toContain('mobile-empty-new-project');

    const settingsNavSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/settings/settings-nav.tsx'),
      'utf8',
    );
    expect(settingsNavSrc).toContain('min-h-11 flex-none items-center gap-1');
    expect(settingsNavSrc).toContain('min-h-11 flex-none items-center gap-1.5');

    const conversationDoc = readFileSync(
      resolve(import.meta.dirname, '../../../apps/web/design/surfaces/conversation.md'),
      'utf8',
    );
    expect(conversationDoc).not.toContain('floats three controls at the top');
  });
});
