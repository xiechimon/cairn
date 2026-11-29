import { describe, expect, it } from 'vitest';
import { projectsWithModelOverride } from '../src/resources/routing-settings-page.js';

const choice = { provider: 'stub', modelId: 'stub-model', thinkingLevel: null };

describe('Settings → Model project override chip', () => {
  it('counts only active projects that set their own model', () => {
    const projects = [
      { id: 'a', archivedAt: null, modelOverrides: { coordinator: choice } },
      { id: 'b', archivedAt: 5, modelOverrides: { coordinator: choice } },
      { id: 'c', archivedAt: null, modelOverrides: undefined },
      { id: 'd', archivedAt: null, modelOverrides: { coordinator: choice } },
    ];
    expect(projectsWithModelOverride(projects).map((p) => p.id)).toEqual(['a', 'd']);
  });

  it('drops a project the moment it becomes archived', () => {
    const active = { id: 'a', archivedAt: null, modelOverrides: { coordinator: choice } };
    expect(projectsWithModelOverride([active])).toHaveLength(1);
    expect(projectsWithModelOverride([{ ...active, archivedAt: 7 }])).toHaveLength(0);
  });
});
