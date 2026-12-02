import type { PickModelBody, UsableFavorite } from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client.js';
import { useLiveData } from './provider.js';

interface ModelChoicesEnvelope {
  models: UsableFavorite[];
}

interface PickedEnvelope {
  mode: string;
}

export type ModelChoiceScope =
  | { kind: 'build'; buildId: string }
  | { kind: 'chief'; teamId: string; threadId: string };

function scopePath(scope: ModelChoiceScope): string {
  return scope.kind === 'build'
    ? `/api/builds/${encodeURIComponent(scope.buildId)}`
    : `/api/teams/${encodeURIComponent(scope.teamId)}/chief/threads/${encodeURIComponent(scope.threadId)}`;
}

export function useModelChoices(scope: ModelChoiceScope, stopKey: string) {
  const { live } = useLiveData();
  const path = scopePath(scope);
  const query = useQuery({
    queryKey: ['model-choices', path, stopKey],
    queryFn: () => api.get<ModelChoicesEnvelope>(`${path}/model-choices`),
    enabled: live,
  });
  return query.data?.models ?? [];
}

export function usePickModel(scope: ModelChoiceScope) {
  const qc = useQueryClient();
  return useMutation({
    meta: { action: '换模型' },
    mutationFn: (body: PickModelBody) =>
      api.post<PickedEnvelope>(`${scopePath(scope)}/model`, body),
    onSettled: () => {
      const prefixes: readonly (readonly unknown[])[] =
        scope.kind === 'build'
          ? [
              ['model-choices', scopePath(scope)],
              ['build', scope.buildId],
              ['todo'],
              ['todos'],
              ['task-model'],
            ]
          : [
              ['model-choices', scopePath(scope)],
              ['chief', scope.teamId],
              ['chiefThread', scope.teamId, scope.threadId],
              ['chiefThreads', scope.teamId],
            ];
      void qc.invalidateQueries({
        predicate: (query) =>
          prefixes.some(
            (prefix) =>
              query.queryKey.length >= prefix.length &&
              prefix.every((part, index) => Object.is(query.queryKey[index], part)),
          ),
      });
    },
  });
}
