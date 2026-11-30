import type { StepJournalRow, UsableFavorite } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { mapTranscript } from '../src/api/mappers.js';
import { LiveDataContext } from '../src/api/provider.js';
import { MODEL_CHOICE_CHIP_CLS, ModelChoices } from '../src/board/model-choice-chips.js';
import { modelChoiceStopKey, threadActionOf } from '../src/board/thread-actions.js';
import { ChiefOutageBanner } from '../src/chief/chief-outage-banner.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { Transcript } from '../src/detail/transcript.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { NOW, todo } from './helpers.js';

const BUILD_ID = 'build-stopped';
const TEAM_ID = 'team-1';
const THREAD_ID = 'thread-1';

const FAVORITE: UsableFavorite = {
  provider: 'relay-b',
  modelId: 'glm-5',
  thinkingLevel: null,
  name: 'GLM-5',
  wireModelId: 'glm-5',
};

type QuotaWait = NonNullable<TodoRecord['quotaWait']>;

function quotaWait(retryAfterMs: number | null): QuotaWait {
  return {
    kind: 'quota',
    providerId: 'claude',
    label: 'Claude',
    modelId: null,
    retryAfterMs,
    probeAt: NOW + 60_000,
    userResumeAt: null,
  };
}

function render(children: ReactNode, cached: [readonly unknown[], unknown][] = []): string {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  for (const [key, data] of cached) client.setQueryData(key, data);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(LiveDataContext.Provider, {
        value: { live: true, teamId: TEAM_ID, userName: 'ian', user: { displayName: 'ian', avatarUrl: null }, teamsQuery: undefined },
        children: createElement(I18nProvider, { initialLocale: 'zh', children }),
      }),
    }),
  );
}

function transcriptLabel(wait: QuotaWait): string {
  const step: StepJournalRow = {
    id: 'step-quota',
    buildId: BUILD_ID,
    kind: 'build',
    machineId: null,
    createdAt: NOW - 30_000,
    status: 'waiting_quota',
    checkpointCommit: null,
    skillInjection: null,
    quotaWait: wait,
  };
  const items = mapTranscript({
    messages: [{ id: 'm1', role: 'user', content: '修一下', createdAt: NOW - 50_000 }],
    steps: [step],
    build: {
      id: BUILD_ID,
      todoId: 'todo-1',
      withPlan: false,
      prevPhase: null,
      triggerSource: 'user',
      planDocId: null,
      errorMessage: null,
      prUrl: null,
      prNumber: null,
      diffHash: null,
      createdAt: NOW - 60_000,
    },
    todo: { ...todo(1, 'building'), quotaWait: wait },
    machineName: null,
    userName: 'ian',
    liveText: '',
  });
  const html = render(
    createElement(MessageScrollerProvider, {
      children: createElement(MessageScroller, {
        children: createElement(Transcript, { transcript: items }),
      }),
    }),
  );
  return [...html.matchAll(/data-testid="failure-marker-label"[^>]*>([^<]*)</g)]
    .map((match) => match[1] ?? '')
    .join('|');
}

function taskChips(stopped: TodoRecord, models: UsableFavorite[]): string {
  const kind = threadActionOf(stopped, false);
  const stopKey = modelChoiceStopKey(stopped, kind);
  if (stopKey === null) return '';
  return render(
    createElement(ModelChoices, {
      scope: { kind: 'build', buildId: BUILD_ID },
      stopKey,
      className: MODEL_CHOICE_CHIP_CLS,
    }),
    [[['model-choices', `/api/builds/${BUILD_ID}`, stopKey], { models }]],
  );
}

test('a task out of quota keeps its notice and offers its usable favorites beside 到点继续', () => {
  const wait = quotaWait(30 * 60_000);
  expect(transcriptLabel(wait)).toContain('恢复');
  const held = { ...todo(1, 'building'), quotaWait: wait };
  expect(threadActionOf(held, false)).toBe('quota-resume');
  expect(taskChips(held, [FAVORITE])).toContain('改用 GLM-5');
});

test('a task with no other usable favorite offers no model button', () => {
  const held = { ...todo(1, 'building'), quotaWait: quotaWait(30 * 60_000) };
  expect(taskChips(held, [])).not.toContain('data-testid="model-choice"');
});

test('a failed task offers its usable favorites beside 立即重试; a running one offers none', () => {
  const failed = todo(1, 'failed');
  expect(threadActionOf(failed, false)).toBe('retry');
  expect(taskChips(failed, [FAVORITE])).toContain('改用 GLM-5');
  expect(modelChoiceStopKey(todo(1, 'building'), threadActionOf(todo(1, 'building'), true))).toBeNull();
});

test('a parked Coordinator turn offers its usable favorites in place of the settings link', () => {
  const outage = { reason: 'quota' as const, model: 'claude-opus', retryAt: NOW + 60_000 };
  const key = [
    'model-choices',
    `/api/teams/${TEAM_ID}/chief/threads/${THREAD_ID}`,
    `quota|${outage.retryAt}`,
  ];
  const thread = { teamId: TEAM_ID, threadId: THREAD_ID };
  const withFavorite = render(
    createElement(ChiefOutageBanner, { outage, thread, onSettings: () => undefined }),
    [[key, { models: [FAVORITE] }]],
  );
  expect(withFavorite).toContain('改用 GLM-5');
  expect(withFavorite).not.toContain('给 Coordinator 换模型');
  const withNone = render(
    createElement(ChiefOutageBanner, { outage, thread, onSettings: () => undefined }),
    [[key, { models: [] }]],
  );
  expect(withNone).not.toContain('data-testid="model-choice"');
  expect(withNone).toContain('给 Coordinator 换模型');
});
