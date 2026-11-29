import { describe, expect, test } from 'vitest';
import { createStepPhases } from '../src/step-phases.js';

describe('a turn phase record explains where the first text went', () => {
  test('reports prepare, session open, prompt size, thinking and text in order', () => {
    let now = 1_000;
    const lines: string[] = [];
    const phases = createStepPhases({
      stepId: 'step-1',
      modelKey: 'doubao/deepseek',
      startedAt: 400,
      now: () => now,
      log: (line) => lines.push(line),
    });
    now = 1_400;
    phases.markPrepareEnd();
    now = 1_450;
    phases.markOpenStart();
    phases.setPromptChars(12_345);
    now = 6_450;
    phases.markOpenEnd();
    now = 6_900;
    phases.markEvent();
    now = 7_400;
    phases.markThinking();
    now = 11_400;
    phases.markText();
    phases.flush();
    phases.flush();

    expect(lines).toEqual([
      'phase step=step-1 model=doubao/deepseek startedAt=400 prepareMs=1000 openMs=5000 promptChars=12345 firstEventMs=6500 firstThinkingMs=7000 firstTextMs=11000',
    ]);
  });

  test('reports a turn that never produced text once, without inventing a time', () => {
    let now = 500;
    const lines: string[] = [];
    const phases = createStepPhases({
      stepId: 'step-2',
      modelKey: 'doubao/deepseek',
      startedAt: 500,
      now: () => now,
      log: (line) => lines.push(line),
    });
    phases.markPrepareEnd();
    now = 600;
    phases.markOpenStart();
    now = 700;
    phases.markOpenEnd();
    now = 800;
    phases.markEvent();
    phases.flush();
    phases.flush();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('firstTextMs=-');
    expect(lines[0]).toContain('openMs=100');
  });
});
