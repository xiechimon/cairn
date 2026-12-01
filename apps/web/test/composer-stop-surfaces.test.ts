import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const source = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

const COORDINATOR_COMPOSER = source('chief/composer-surface.tsx');
const COORDINATOR_THREAD = source('chief/chief-conversation.tsx');
const TASK_COMPOSER = source('detail/composer.tsx');

describe('the Coordinator composer offers no stop control and the task composer keeps one', () => {
  test('the Coordinator composer renders no stop square', () => {
    expect(COORDINATOR_COMPOSER).not.toContain('chief-composer-stop');
    expect(COORDINATOR_COMPOSER).not.toContain('composer-stop');
  });

  test('the composer block reports the turn state the removed square used to carry', () => {
    expect(COORDINATOR_THREAD).toContain("data-turn={canStop ? 'active' : 'idle'}");
    expect(COORDINATOR_THREAD).toContain('onStop: () => stopTurnRef.current?.()');
  });

  test('the task thread composer keeps its stop square', () => {
    expect(TASK_COMPOSER).toContain("'composer-stop'");
    expect(TASK_COMPOSER).toContain('<span className={STOP_GLYPH_CLS} />');
  });
});
