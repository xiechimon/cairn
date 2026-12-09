import { CHIEF_REMOTE_TOOLS } from '@cairn/shared';
import { describe, expect, test } from 'vitest';

describe('Reflect default-silent contract', () => {
  test('schedule_no_update description instructs silence when healthy and notify_user only on actionable anomalies', () => {
    const tool = CHIEF_REMOTE_TOOLS.find((entry) => entry.name === 'schedule_no_update');
    expect(tool?.description).toMatch(/healthy|nothing actionable/i);
    expect(tool?.description).toMatch(/failed|stalled|needs-input/i);
  });
});
