import { useMemo } from 'react';
import { useChiefThreads, useTasks } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { withoutClosed } from '../fixtures/deletions.js';
import type { FixtureSet } from '../fixtures/records.js';
import { useArchivedProjectIds } from './project-archive.js';
import {
  promoteStartingTasks,
  type TasksView,
  tasksFromFixture,
  tasksFromQuery,
} from './tasks-sections.js';

export function useTasksView(fixture: FixtureSet): TasksView {
  const { live, teamId } = useLiveData();
  const tasksQ = useTasks(teamId, live);
  const threadsQ = useChiefThreads(teamId, live);
  const archived = useArchivedProjectIds(fixture);
  return useMemo(() => {
    const tasks = live
      ? promoteStartingTasks(tasksFromQuery(tasksQ.data), threadsQ.data)
      : tasksFromFixture(withoutClosed(fixture.todos), fixture.chief?.stream ?? []);
    return {
      entries: tasks.entries.filter(({ todo }) => !archived.has(todo.projectId)),
      questions: tasks.questions.filter(
        ({ projectId }) => projectId === null || !archived.has(projectId),
      ),
    };
  }, [live, tasksQ.data, threadsQ.data, fixture, archived]);
}
