import { CHIEF_REMOTE_TOOLS, WORKER_REMOTE_TOOLS, WORKER_REMOTE_TOOLS_GITHUB } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { assertWorkerScheduleInterval } from '../src/services/schedules.js';

const toolNames = [
  'schedule_create',
  'get_schedule',
  'schedule_update',
  'schedule_pause',
  'schedule_clear',
];

describe('worker thread schedule tools', () => {
  test('both worker tool lists advertise the schedule tools without scope parameters', () => {
    for (const tools of [WORKER_REMOTE_TOOLS, WORKER_REMOTE_TOOLS_GITHUB]) {
      for (const name of toolNames) {
        const tool = tools.find((tool) => tool.name === name);
        expect(tool, name).toBeDefined();
        expect(JSON.stringify(tool?.parameters)).not.toMatch(/todoId|teamId/);
        expect(tool?.replaySafe === true).toBe(name === 'get_schedule');
      }
    }
  });

  test('team schedules describes completed history and its next-run state', () => {
    const description = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'schedules')?.description;
    expect(description).toContain('lastRunStatus');
    expect(description).toContain('nextRunAt');
    expect(description).toMatch(/completed.*retained/i);
  });

  test('get_schedule describes retained completed one-shots and their status', () => {
    for (const tools of [WORKER_REMOTE_TOOLS, WORKER_REMOTE_TOOLS_GITHUB]) {
      const description = tools.find((tool) => tool.name === 'get_schedule')?.description;
      expect(description).toContain('lastRunStatus');
      expect(description).toMatch(/completed.*retained/i);
      expect(description).not.toMatch(/one-shot.*removed/i);
    }
  });
});

describe('worker cron minimum across the daily cycle', () => {
  test.each(['2026-10-31T08:03:00Z', '2026-10-31T08:06:00Z'])(
    'accepts one-minute cadences independently of creation time %s',
    (now) => {
      for (const cron of ['*/1 * * * *', '0,1 * * * *', '0,5 * * * *', '0,55 0,23 * * *']) {
        expect(() =>
          assertWorkerScheduleInterval(
            { kind: 'cron', at: null, tz: 'UTC', cron },
            Date.parse(now),
          ),
        ).not.toThrow();
      }
    },
  );

  test.each(['*/15 * * * *', '0,15 0 1 * *', '0 0 * * *', '0,55 0,23 * * 1'])(
    'accepts safe daily and sparse calendar gaps: %s',
    (cron) => {
      for (const now of ['2026-10-31T08:03:00Z', '2026-10-31T08:06:00Z']) {
        expect(() =>
          assertWorkerScheduleInterval(
            { kind: 'cron', at: null, tz: 'UTC', cron },
            Date.parse(now),
          ),
        ).not.toThrow();
      }
    },
  );
});
