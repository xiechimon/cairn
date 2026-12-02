import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { projectsQueryKey } from '../src/api/hooks.js';
import { useThreadMentions } from '../src/board/use-thread-mentions.js';
import { installPresenceDom } from './presence-dom.js';

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: true, teamId: 'team-1', userName: 'Owner' }),
}));

let mockProjects: Array<{
  id: string;
  name: string;
  teamId: string;
  repoKind: 'github' | 'local' | null;
  archivedAt?: number | null;
}> = [];

vi.mock('../src/api/client.js', () => ({
  api: {
    get: vi.fn(async (path: string) => {
      if (path.startsWith('/api/projects?')) return mockProjects;
      if (path.endsWith('/files')) return { files: [{ path: 'README.md', type: 'file' }] };
      return [];
    }),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderMentions(qc: QueryClient, projectId: string | undefined) {
  const { host } = installPresenceDom();
  let result: ReturnType<typeof useThreadMentions> | undefined;
  function Probe() {
    result = useThreadMentions(projectId);
    return null;
  }
  const root = createRoot(host as unknown as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, {
        client: qc,
        children: createElement(MemoryRouter, {
          children: createElement(Probe),
        }),
      }),
    );
  });
  return () => result;
}

const requestedFilePaths = () =>
  vi
    .mocked(api.get)
    .mock.calls.map(([path]) => path)
    .filter((path) => path.includes('/files'));

test('skips /api/projects/:id/files for non-repo projects and unknown projects', async () => {
  mockProjects = [{ id: 'proj-no-repo', name: 'Notes', teamId: 'team-1', repoKind: null }];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(projectsQueryKey('team-1'), mockProjects);
  qc.setQueryData(['skills', 'team-1'], []);
  qc.setQueryData(['machines', 'team-1'], []);

  await renderMentions(qc, 'proj-no-repo');
  await renderMentions(qc, 'proj-missing');

  expect(requestedFilePaths()).toEqual([]);
});

test('fetches /api/projects/:id/files when the project has a bound repo or local folder, including archived ones', async () => {
  mockProjects = [
    { id: 'proj-repo', name: 'Repo', teamId: 'team-1', repoKind: 'github' },
    {
      id: 'proj-archived-local',
      name: 'Old Local',
      teamId: 'team-1',
      repoKind: 'local',
      archivedAt: 1000,
    },
  ];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(projectsQueryKey('team-1'), mockProjects);
  qc.setQueryData(['skills', 'team-1'], []);
  qc.setQueryData(['machines', 'team-1'], []);

  const readRepo = await renderMentions(qc, 'proj-repo');
  const readArchived = await renderMentions(qc, 'proj-archived-local');

  await vi.waitFor(() => {
    expect(requestedFilePaths()).toEqual([
      '/api/projects/proj-repo/files',
      '/api/projects/proj-archived-local/files',
    ]);
  });
  await vi.waitFor(() => {
    expect(readRepo()?.files).toEqual([{ path: 'README.md', type: 'file' }]);
    expect(readArchived()?.files).toEqual([{ path: 'README.md', type: 'file' }]);
  });
  expect(readRepo()?.groups.project.map((p) => p.id)).toEqual(['proj-repo']);
});
