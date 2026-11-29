import { beforeEach, expect, test, vi } from 'vitest';
import { ProjectHomeRedirect } from '../src/pages/project-redirect.js';

const route = vi.hoisted(() => ({ search: '' }));

vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  Navigate: 'navigate',
  useParams: () => ({ id: 'project-1' }),
  useSearchParams: () => [new URLSearchParams(route.search), vi.fn()],
}));

function redirectTarget() {
  const element = ProjectHomeRedirect({});
  const target = element.props.to as { pathname: string; search: string };
  return { pathname: target.pathname, params: Object.fromEntries(new URLSearchParams(target.search)) };
}

beforeEach(() => {
  route.search = '';
});

test('a scheduled project tab is kept and opens the Tasks pane', () => {
  route.search = '?scenario=home-c&tab=scheduled';
  expect(redirectTarget()).toEqual({
    pathname: '/app',
    params: {
      scenario: 'home-c',
      project: 'project-1',
      chat: '1',
      pane: 'tasks',
      tab: 'scheduled',
    },
  });
});

test('an unknown project tab is normalized back to the conversation', () => {
  route.search = '?scenario=home-c&tab=unknown';
  expect(redirectTarget()).toEqual({
    pathname: '/app',
    params: { scenario: 'home-c', project: 'project-1', chat: '1' },
  });
});
