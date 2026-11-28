import { describe, expect, it } from 'vitest';
import { statusLineMeta } from '../src/board/side-chat.js';
import { formatRetryClock, quotaWaitWhen, todoRetryPhrase } from '../src/board/retry-copy.js';
import type { TodoRecord } from '../src/fixtures/records.js';

const NOW = Date.parse('2026-11-29T04:16:00+08:00');

const t = (key: string, params?: Record<string, string | number>): string =>
  params === undefined
    ? key
    : key.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));

const held = (over: Partial<TodoRecord> = {}): TodoRecord =>
  ({
    id: 't',
    title: '整理反馈',
    phase: 'building',
    phaseAt: NOW - 60_000,
    ...over,
    quotaWait: {
      kind: 'quota',
      providerId: 'claude-pro',
      label: 'Claude Pro',
      modelId: 'claude-sonnet-5-5',
      retryAfterMs: 60_000,
      probeAt: NOW + 60_000,
      ...(over.quotaWait ?? {}),
    },
  }) as TodoRecord;

describe('quota wait wording', () => {
  it('the card phrase names the model and the resume time', () => {
    const phrase = todoRetryPhrase(held());
    expect(phrase?.key).toBe('等待额度 · {model} · {time} 恢复');
    expect(phrase?.params?.model).toBe('claude-sonnet-5-5');
  });

  it('the task-detail line says the model and time without repeating the wait word the status already carries', () => {
    const meta = statusLineMeta({
      todo: held(),
      platformWait: null,
      now: NOW,
      updates: null,
      t,
    });
    expect(meta).toBe(`claude-sonnet-5-5 · ${formatRetryClock(NOW + 60_000)} 恢复`);
    expect(meta).not.toContain('等待额度');
  });

  it('a wait without a reported model still says when it resumes', () => {
    const phrase = quotaWaitWhen(NOW + 60_000, null);
    expect(phrase.key).toBe('{time} 恢复');
  });
});
