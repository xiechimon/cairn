import { skillLearningEventsResponseSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { skillLearningEvent, team } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const FAKE_KEY = `sk-${'q'.repeat(32)}`;

type EventRow = typeof skillLearningEvent.$inferInsert;

function eventRow(teamId: string, id: string, createdAt: number, extra: Partial<EventRow> = {}) {
  return {
    id,
    teamId,
    projectId: null,
    threadId: null,
    messageId: null,
    status: 'empty' as const,
    action: null,
    skillId: null,
    summary: '',
    previousDescription: null,
    previousContent: null,
    createdContent: null,
    reviewedMessageAt: createdAt - 1,
    createdAt,
    undoneAt: null,
    ...extra,
  };
}

function boot() {
  const s = bootServer();
  disposables.push(() => s.dispose());
  return s;
}

async function listEvents(s: ReturnType<typeof boot>, query = '') {
  const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/skill-learning${query}`);
  expect(res.status).toBe(200);
  return skillLearningEventsResponseSchema.strict().parse(await res.json()).events;
}

describe('GET /api/teams/:id/skill-learning', () => {
  test('lists every review outcome newest first without stored skill bodies', async () => {
    const s = boot();
    const teamId = s.team.id;
    s.db
      .insert(skillLearningEvent)
      .values([
        eventRow(teamId, 'ev-empty', 1_000),
        eventRow(teamId, 'ev-rejected', 2_000, {
          status: 'rejected',
          summary: 'cites no failed work step followed by one that worked',
        }),
        eventRow(teamId, 'ev-applied', 3_000, {
          status: 'applied',
          action: 'create',
          skillId: 'build-web-before-e2e',
          threadId: 'thread-1',
          messageId: 'msg-1',
          summary: `Build the web package before Playwright; token ${FAKE_KEY}`,
          createdContent: '---\nname: build-web-before-e2e\n---\nSECRET BODY',
        }),
        eventRow(teamId, 'ev-undone', 4_000, {
          status: 'undone',
          action: 'update',
          skillId: 'deploy-check',
          summary: 'Check the deployed SHA',
          previousContent: 'OLD BODY',
          undoneAt: 4_500,
        }),
      ])
      .run();

    const events = await listEvents(s);

    expect(events.map((e) => e.id)).toEqual(['ev-undone', 'ev-applied', 'ev-rejected', 'ev-empty']);
    expect(events[0]).toEqual({
      id: 'ev-undone',
      projectId: null,
      status: 'undone',
      action: 'update',
      skillId: 'deploy-check',
      summary: 'Check the deployed SHA',
      rejectionReason: null,
      threadId: null,
      reviewedMessageAt: 3_999,
      createdAt: 4_000,
      undoneAt: 4_500,
    });
    expect(events[1]).toMatchObject({ status: 'applied', action: 'create', threadId: 'thread-1' });
    expect(events[1]?.summary).toContain('Build the web package before Playwright');
    expect(events[1]?.summary).not.toContain(FAKE_KEY);
    expect(events[2]).toMatchObject({
      status: 'rejected',
      summary: null,
      rejectionReason: 'cites no failed work step followed by one that worked',
    });
    expect(events[3]).toMatchObject({ status: 'empty', summary: null, rejectionReason: null });
    expect(JSON.stringify(events)).not.toMatch(/SECRET BODY|OLD BODY|msg-1/);
  });

  test('defaults to 50 events, honours limit, and caps it at 200', async () => {
    const s = boot();
    const teamId = s.team.id;
    s.db
      .insert(skillLearningEvent)
      .values(
        Array.from({ length: 205 }, (_, i) =>
          eventRow(teamId, `ev-${String(i).padStart(3, '0')}`, 10_000 + i),
        ),
      )
      .run();

    const byDefault = await listEvents(s);
    expect(byDefault).toHaveLength(50);
    expect(byDefault[0]?.id).toBe('ev-204');

    const three = await listEvents(s, '?limit=3');
    expect(three.map((e) => e.id)).toEqual(['ev-204', 'ev-203', 'ev-202']);

    expect(await listEvents(s, '?limit=1000')).toHaveLength(200);
    expect(await listEvents(s, '?limit=abc')).toHaveLength(50);
  });

  test("never returns another team's events and 404s for a team that is not this server's", async () => {
    const s = boot();
    s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: 1 }).run();
    s.db
      .insert(skillLearningEvent)
      .values([
        eventRow(s.team.id, 'ev-mine', 1_000),
        eventRow('other-team', 'ev-theirs', 2_000, { status: 'rejected', summary: 'theirs' }),
      ])
      .run();

    expect((await listEvents(s)).map((e) => e.id)).toEqual(['ev-mine']);
    const foreign = await req(s.app, 'GET', '/api/teams/other-team/skill-learning');
    expect(foreign.status).toBe(404);
  });
});
