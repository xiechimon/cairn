import type { ChiefGetResponse, ConversationModel, TopModel } from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ModelOption } from '../fixtures/records.js';
import { RESOURCES } from '../fixtures/resources.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import { settingsHref } from '../settings/settings-href.js';
import { api } from './client.js';
import { useFrequentModels } from './frequent-models.js';
import { useChief, useModelSources } from './hooks.js';
import { toModelOptions } from './mappers.js';
import { useLiveData } from './provider.js';

export interface ModelControl {
  model: ConversationModel | null;
  noModel: boolean;
  defaultHref: string;
  choose: (model: TopModel | null) => void;
}

export function useModelCatalog(): {
  options: ModelOption[];
  favorites: TopModel[];
  ready: boolean;
} {
  const { live, teamId } = useLiveData();
  const [params] = useSearchParams();
  const sourcesQ = useModelSources(teamId, live);
  const favoritesQ = useFrequentModels(teamId, live);
  if (live) {
    return {
      options: toModelOptions(sourcesQ.data?.sources ?? []),
      favorites: favoritesQ.data?.models ?? [],
      ready: sourcesQ.data !== undefined,
    };
  }
  const fixture = resolveScenario(params);
  return {
    options: toModelOptions(fixture.resources?.providerSources ?? RESOURCES.providerSources),
    favorites: fixture.resources?.topModels ?? [],
    ready: true,
  };
}

function useFixtureModel(enabled: boolean): {
  model: ConversationModel | null;
  choose: (model: TopModel | null) => void;
} {
  const { options } = useModelCatalog();
  const [choice, setChoice] = useState<TopModel | null>(null);
  const first = options[0];
  if (!enabled || first === undefined) return { model: null, choose: setChoice };
  const fallback = { provider: first.provider, modelId: first.modelId };
  return {
    model: {
      choice,
      next: choice === null ? fallback : { provider: choice.provider, modelId: choice.modelId },
      projectDefault: fallback,
      fromNextTurn: false,
      out: null,
    },
    choose: setChoice,
  };
}

function optimistic(prior: ConversationModel, choice: TopModel | null): ConversationModel {
  return {
    ...prior,
    choice,
    next:
      choice === null
        ? prior.projectDefault
        : { provider: choice.provider, modelId: choice.modelId },
  };
}

export function useThreadModelControl(
  threadId: string | null,
  noModel: boolean,
): ModelControl | null {
  const { live, teamId } = useLiveData();
  const qc = useQueryClient();
  const chiefQ = useChief(teamId, live, threadId);
  const fixture = useFixtureModel(!live);
  const key = ['chief', teamId, threadId];
  const save = useMutation({
    meta: { action: '切换模型' },
    mutationFn: (choice: TopModel | null) =>
      api.put<ConversationModel>(`/api/teams/${teamId}/chief/threads/${threadId}/model`, {
        model: choice,
      }),
    onMutate: async (choice) => {
      await qc.cancelQueries({ queryKey: key });
      const prior = qc.getQueryData<ChiefGetResponse>(key);
      if (prior?.conversationModel != null) {
        qc.setQueryData(key, {
          ...prior,
          conversationModel: optimistic(prior.conversationModel, choice),
        });
      }
      return { prior };
    },
    onError: (_error, _choice, context) => {
      if (context?.prior !== undefined) qc.setQueryData(key, context.prior);
    },
    onSuccess: (saved) => {
      qc.setQueryData<ChiefGetResponse>(key, (prior) =>
        prior === undefined ? prior : { ...prior, conversationModel: saved },
      );
    },
  });
  if (!live) {
    return {
      model: fixture.model,
      noModel,
      defaultHref: COORDINATOR_ROUTING_HREF,
      choose: fixture.choose,
    };
  }
  if (threadId === null) return null;
  const model = chiefQ.data?.conversationModel ?? null;
  if (model === null && !noModel) return null;
  return {
    model,
    noModel,
    defaultHref: COORDINATOR_ROUTING_HREF,
    choose: (choice) => save.mutate(choice),
  };
}

export function useTaskModelControl(todoId: string, running: boolean): ModelControl | null {
  const { live } = useLiveData();
  const qc = useQueryClient();
  const fixture = useFixtureModel(!live);
  const key = ['task-model', todoId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.get<ConversationModel>(`/api/todos/${todoId}/model`),
    enabled: live,
  });
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current === running) return;
    wasRunning.current = running;
    if (live) void qc.invalidateQueries({ queryKey: ['task-model', todoId] });
  }, [live, running, qc, todoId]);
  const save = useMutation({
    meta: { action: '切换模型' },
    mutationFn: (choice: TopModel | null) =>
      api.put<ConversationModel>(`/api/todos/${todoId}/model`, { model: choice }),
    onMutate: async (choice) => {
      await qc.cancelQueries({ queryKey: key });
      const prior = qc.getQueryData<ConversationModel>(key);
      if (prior !== undefined) qc.setQueryData(key, optimistic(prior, choice));
      return { prior };
    },
    onError: (_error, _choice, context) => {
      if (context?.prior !== undefined) qc.setQueryData(key, context.prior);
    },
    onSuccess: (saved) => qc.setQueryData(key, saved),
  });
  if (!live) {
    return {
      model: fixture.model,
      noModel: false,
      defaultHref: settingsHref('routing'),
      choose: fixture.choose,
    };
  }
  if (query.data === undefined) return null;
  return {
    model: query.data,
    noModel: false,
    defaultHref: settingsHref('routing'),
    choose: (choice) => save.mutate(choice),
  };
}
