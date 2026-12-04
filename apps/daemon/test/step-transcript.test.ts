import {
  type AgentTodoItem,
  gitCredentialRowContent,
  transcriptPromptRowId,
  type WorkspaceHookNoteData,
  workspaceHookRowContent,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import type { TranscriptMessage } from '../src/journal.js';
import type { MachineApi } from '../src/machine-client.js';
import { type StepTranscriptSeed, seedStepTranscript } from '../src/step-transcript-seed.js';
import { StepTranscriptStream } from '../src/step-transcript-stream.js';

const INSTANCE = 'A'.repeat(48);

const hook = (name: 'setup' | 'resume', output: string): WorkspaceHookNoteData => ({
  name,
  status: 'ok',
  exitCode: 0,
  output,
  totalChars: output.length,
  ms: 1,
});

function seeded(overrides: Partial<StepTranscriptSeed>): TranscriptMessage[] {
  const rows: TranscriptMessage[] = [];
  seedStepTranscript(
    { upsert: (row) => rows.push(row) },
    {
      stepId: 's1',
      now: () => 500,
      modelKey: 'm',
      skippedNoVisionCount: 0,
      prompt: null,
      workspaceHooks: [],
      gitCredentialSource: null,
      redact: (text) => text,
      ...overrides,
    },
  );
  return rows;
}

function harness(
  options: {
    now?: () => number;
    rowFails?: boolean;
    workspace?: string | null;
    finalReplyOnly?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const rows: TranscriptMessage[] = [];
  const todos: AgentTodoItem[][] = [];
  const logs: string[] = [];
  const transcriptRow = vi.fn(async (_stepId: string, row: { id: string }) => {
    calls.push(`row:${row.id}`);
    if (options.rowFails === true) throw new Error('relay down');
  });
  const client = {
    transcriptDelta: async (_stepId: string, text: string) => {
      calls.push(`text:${text}`);
    },
    thinkingDelta: async (_stepId: string, text: string) => {
      calls.push(`thinking:${text}`);
    },
    transcriptRow,
  } as unknown as MachineApi;
  const stream = new StepTranscriptStream({
    stepId: 's1',
    client,
    transcript: { upsert: (row) => rows.push(row) },
    agentTodo: { report: (items) => todos.push([...items]) },
    now: options.now ?? (() => 100),
    log: (line) => logs.push(line),
    ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
    ...(options.finalReplyOnly === true ? { finalReplyOnly: true } : {}),
  });
  return { stream, calls, rows, todos, logs, transcriptRow };
}

describe('seedStepTranscript', () => {
  test('nothing to seed writes no rows', () => {
    expect(seeded({})).toEqual([]);
  });

  test('rows come in order: image skip, prompt, workspace hooks, git credential', () => {
    const ws = hook('resume', 'ok');
    const rows = seeded({
      skippedNoVisionCount: 2,
      prompt: 'do it',
      workspaceHooks: [ws],
      gitCredentialSource: 'machine',
    });
    expect(rows.map((r) => r.id)).toEqual([
      'image-skip-s1',
      transcriptPromptRowId('s1'),
      'hook-resume-s1',
      'git-credential-s1',
    ]);
    expect(rows[1]).toMatchObject({ role: 'user', content: 'do it' });
    expect(rows[2]?.content).toBe(workspaceHookRowContent(ws, 'ok'));
    expect(rows[3]?.content).toBe(gitCredentialRowContent('machine'));
  });

  test('hook output is redacted before it is written', () => {
    const rows = seeded({
      workspaceHooks: [hook('setup', 'token=abc')],
      redact: (text) => text.replace('abc', '***'),
    });
    expect(rows[0]?.content).toBe(workspaceHookRowContent(hook('setup', 'token=abc'), 'token=***'));
  });
});

describe('StepTranscriptStream', () => {
  test('a sealed segment flushes pending deltas before its row is relayed', async () => {
    const h = harness();
    h.stream.pushThinking('hmm');
    h.stream.pushText('hello');
    await h.stream.segments.append('text', 'hello');
    await h.stream.segments.seal();
    expect(h.calls).toEqual(['thinking:hmm', 'text:hello', 'row:msg-s1-1']);
    expect(h.rows).toEqual([
      {
        id: 'msg-s1-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        createdAt: 100,
      },
    ]);
  });

  test('a workspace wait note is stored as a chief notice and relayed', async () => {
    const h = harness();
    const stream = h.stream as unknown as { pushWorkspaceWait(waitMs: number): Promise<void> };
    await stream.pushWorkspaceWait(60_000);
    expect(h.calls).toEqual(['row:msg-s1-1']);
    expect(h.rows).toEqual([
      {
        id: 'msg-s1-1',
        role: 'system',
        content: JSON.stringify({
          kind: 'chief_notice',
          message: '另一个对话正在使用这个工作区，这条消息在等它结束后再继续（最多 60 秒）。',
          provenance: 'workspace-wait',
          copy: {
            key: 'workspace_wait_notice',
            vars: { seconds: '60' },
          },
        }),
        createdAt: 100,
      },
    ]);
  });

  test('row timestamps and message ids stay strictly increasing under a frozen clock', () => {
    const h = harness();
    expect([h.stream.rowCreatedAt(), h.stream.rowCreatedAt(), h.stream.rowCreatedAt()]).toEqual([
      100, 101, 102,
    ]);
    expect([h.stream.nextMessageId(), h.stream.nextMessageId()]).toEqual(['msg-s1-1', 'msg-s1-2']);
  });

  test('a text segment carrying a todo list reports it', async () => {
    const h = harness();
    await h.stream.segments.append('text', '- [x] read\n- [ ] write');
    await h.stream.segments.seal();
    expect(h.todos).toEqual([
      [
        { text: 'read', state: 'done' },
        { text: 'write', state: 'todo' },
      ],
    ]);
  });

  test('a failed row relay is logged and the row is still kept locally', async () => {
    const h = harness({ rowFails: true });
    await h.stream.segments.append('text', 'x');
    await h.stream.segments.seal();
    expect(h.rows).toHaveLength(1);
    expect(h.logs).toEqual(['segment row relay failed: relay down']);
  });

  test('a scheduled Coordinator run sends no live text and posts only its last text when it ends', async () => {
    const h = harness({ finalReplyOnly: true });
    h.stream.pushText('Reading the page first.');
    await h.stream.segments.append('text', 'Reading the page first.');
    await h.stream.segments.seal();
    h.stream.pushThinking('hmm');
    await h.stream.segments.append('thinking', 'hmm');
    await h.stream.segments.seal();
    h.stream.pushText('Daily brief');
    await h.stream.segments.append('text', 'Daily brief');
    await h.stream.segments.seal();
    expect(h.calls).toEqual(['thinking:hmm', 'row:msg-s1-1']);
    await h.stream.releaseReply();
    h.stream.flushDeltas();
    await Promise.resolve();
    expect(h.calls).toEqual(['thinking:hmm', 'row:msg-s1-1', 'row:msg-s1-2']);
    expect(h.rows.map((row) => row.content)).toEqual([
      [{ type: 'thinking', thinking: 'hmm' }],
      [{ type: 'text', text: 'Daily brief' }],
    ]);
  });

  test('discarded deltas are never sent', async () => {
    const h = harness();
    h.stream.pushText('dropped');
    h.stream.discardAttempt();
    h.stream.flushDeltas();
    await Promise.resolve();
    expect(h.calls).toEqual([]);
  });

  test('every assistant text row of the step carries the one prepared-workspace instance', async () => {
    const { stream, transcriptRow, rows } = harness({ workspace: INSTANCE });
    await stream.segments.append('text', 'Saved report.md');
    await stream.segments.seal();
    await stream.segments.append('text', 'And notes.md');
    await stream.segments.seal();
    expect(transcriptRow).toHaveBeenCalledTimes(2);
    expect(transcriptRow.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
      INSTANCE,
      INSTANCE,
    ]);
    expect(JSON.stringify(rows)).not.toContain(INSTANCE);
  });

  test('thinking rows and unbound steps stay as before', async () => {
    const bound = harness({ workspace: INSTANCE });
    await bound.stream.segments.append('thinking', 'hmm');
    await bound.stream.segments.seal();
    expect(bound.transcriptRow.mock.calls[0]).toHaveLength(2);

    const unbound = harness();
    await unbound.stream.segments.append('text', 'Saved report.md');
    await unbound.stream.segments.seal();
    expect(unbound.transcriptRow.mock.calls[0]).toHaveLength(2);

    const refused = harness({ workspace: null });
    await refused.stream.segments.append('text', 'Saved report.md');
    await refused.stream.segments.seal();
    expect(refused.transcriptRow.mock.calls[0]).toHaveLength(2);
  });
});
