import { useSearchParams } from 'react-router';
import { useMachines, useProjectFiles, useProjects, useSkills } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { resolveScenario } from '../fixtures/scenario.js';
import type { FileMentionEntry, MentionGroups } from '../overlay/mention-token.js';

export function useThreadMentions(projectId: string | undefined): {
  groups: MentionGroups;
  files: FileMentionEntry[] | undefined;
} {
  const { live, teamId } = useLiveData();
  const [searchParams] = useSearchParams();
  const projectsQ = useProjects(teamId, live);
  const allProjectsQ = useProjects(teamId, live, { includeArchived: true });
  const skillsQ = useSkills(teamId, live);
  const machinesQ = useMachines(teamId, live);
  const currentProject =
    projectId === undefined ? undefined : allProjectsQ.data?.find((p) => p.id === projectId);
  const filesQ = useProjectFiles(projectId, live && currentProject?.repoKind != null);
  if (live) {
    return {
      groups: {
        todo: [],
        agent: [],
        project: (projectsQ.data ?? []).map((p) => ({ id: p.id, label: p.name })),
        skill: (skillsQ.data ?? []).map((s) => ({
          id: s.id,
          label: s.name,
          subtitle: s.description ?? undefined,
        })),
        machine: (machinesQ.data ?? []).map((m) => ({
          id: m.id,
          label: m.name,
          capabilities: m.capabilities ?? undefined,
        })),
      },
      files: (filesQ.data?.files ?? []).map((f) => ({ path: f.path, type: f.type })),
    };
  }
  const fixture = resolveScenario(searchParams);
  return {
    groups: {
      todo: [],
      agent: (fixture.team?.agents ?? []).map((a) => ({
        id: a.id,
        label: a.displayName,
        subtitle: a.role ?? a.model,
      })),
      project: Object.entries(fixture.projectNames ?? {}).map(([id, name]) => ({
        id,
        label: name,
      })),
      skill: (fixture.resources?.skills ?? []).map((s) => ({
        id: s.name,
        label: s.name,
        subtitle: s.description,
      })),
      machine: (fixture.resources?.machines ?? []).map((m) => ({
        id: m.name,
        label: m.name,
        capabilities: m.capabilities ?? undefined,
      })),
    },
    files: undefined,
  };
}
