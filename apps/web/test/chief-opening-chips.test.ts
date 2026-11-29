import { describe, expect, test } from 'vitest';
import { mapChief, type MessageRow } from '../src/api/mappers.js';
import type { ChiefThread } from '@cairn/shared';

const THREAD = {
  id: 'chief-channel',
  chiefId: 'chief-u1-t1',
  userId: 'u1',
  teamId: 't1',
  projectId: 'p-1',
  title: 'dogfood',
  createdAt: 1,
  updatedAt: 1,
  lastTurnAt: 2,
  session: null,
  pendingSessionResumeAt: null,
  toolDefHashes: {},
  toolResultHashes: {},
  activeRun: null,
  pending: [],
} as unknown as ChiefThread;

const ENV = {
  chief: {
    id: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    agent: { agentId: 'agent-1' },
    lastTurnAt: null,
    createdAt: 0,
    tz: null,
    model: null,
  },
  agentActor: null,
  context: null,
  watches: [],
  wakes: [],
} as unknown as Parameters<typeof mapChief>[0];

const CHIPS: MessageRow = {
  id: 'quick-replies-step',
  role: 'system',
  content: JSON.stringify({ kind: 'quick_replies', stepId: 'step', replies: ['做个计划'] }),
  createdAt: 1_795_930_470_000,
  projectId: 'p-1',
};

const USER: MessageRow = {
  id: 'msg-user-1',
  role: 'user',
  content: '帮我设个提醒，今天 13:40 提醒我去倒杯水喝。',
  createdAt: 1_795_930_490_000,
  projectId: 'p-1',
};

describe('a channel opening that offers chips before any reply text renders', () => {
  test('the user’s first message closes the opening without an empty reduce', () => {
    expect(() =>
      mapChief(ENV, {
        threads: [THREAD],
        activeThreadId: THREAD.id,
        messages: [CHIPS, USER],
      }),
    ).not.toThrow();
  });
});
