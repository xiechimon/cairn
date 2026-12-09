import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamAppendRequest, StreamRecordInput } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { OarStreamRecordPump } from '../src/record-pump.js';
import {
  buildTuiResumeCommand,
  GuiTuiHandoffCoordinator,
  readIncrementalJsonlRecords,
} from '../src/tui-handoff.js';

describe('Area 5: §11 GUI ⇄ TUI Same-Session Exclusive --resume <id> Handoff', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('builds native CLI resume commands for claude-code, codex, and pi', () => {
    expect(
      buildTuiResumeCommand({ runtime: 'claude-code', runtimeSessionId: 'claude-123' }),
    ).toEqual({ command: 'claude', args: ['--resume', 'claude-123'] });

    expect(buildTuiResumeCommand({ runtime: 'codex', runtimeSessionId: 'codex-456' })).toEqual({
      command: 'codex',
      args: ['resume', 'codex-456'],
    });

    expect(
      buildTuiResumeCommand({
        runtime: 'pi',
        runtimeSessionId: 'pi-789',
        sessionFile: '/tmp/pi-session.jsonl',
      }),
    ).toEqual({ command: 'pi', args: ['--session', '/tmp/pi-session.jsonl'] });
  });

  test('enforces OAR_ACTIVE -> HANDOFF_DRAINING -> TUI_ACTIVE -> OAR_ACTIVE and syncs newly appended JSONL lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-tui-handoff-'));
    dirs.push(dir);
    const transcriptPath = join(dir, 'session-123.jsonl');

    // Existing GUI history written before TUI handoff
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'user', content: 'Initial GUI prompt' })}\n${JSON.stringify({
        type: 'assistant',
        content: 'Initial GUI reply',
      })}\n`,
      'utf8',
    );

    const coordinator = new GuiTuiHandoffCoordinator();
    const sid = 'cairn-sess-1';
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(false);

    // Declining abort during active turn rolls back cleanly to OAR_ACTIVE
    const declined = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => true,
      confirmAbort: () => false,
    });
    expect(declined).toEqual({ ok: false, state: 'OAR_ACTIVE', reason: 'aborted_by_user' });
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');

    // Draining turn succeeds -> HANDOFF_DRAINING
    let active = true;
    const begun = await coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => active,
      drainTurn: async () => {
        active = false;
      },
    });
    expect(begun).toEqual({ ok: true, state: 'HANDOFF_DRAINING' });
    expect(coordinator.isComposerLocked(sid)).toBe(true);

    // Activate TUI in exact worktreePath + materialized SessionOptions.env
    const launch = coordinator.activateTui(sid, {
      worktreePath: dir,
      env: { CLAUDE_CONFIG_DIR: '/tmp/isolated-claude', ANTHROPIC_API_KEY: null },
      runtime: 'claude-code',
      runtimeSessionId: 'claude-123',
      transcriptPath,
    });
    expect(coordinator.getState(sid)).toBe('TUI_ACTIVE');
    expect(coordinator.isComposerLocked(sid)).toBe(true);
    expect(launch.worktreePath).toBe(dir);
    expect(launch.env).toEqual({
      CLAUDE_CONFIG_DIR: '/tmp/isolated-claude',
      ANTHROPIC_API_KEY: null,
    });
    expect(launch.command).toBe('claude');
    expect(launch.args).toEqual(['--resume', 'claude-123']);

    // Simulate TUI writing 2 new complete turns + 1 incomplete trailing line
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'user', content: '/compact' })}\n${JSON.stringify({
        type: 'assistant',
        content: 'Compacted context in TUI',
      })}\n{"type":"assistant","content":"partial`,
      'utf8',
    );

    const appended: StreamRecordInput[] = [];
    const pump = new OarStreamRecordPump({
      sessionId: sid,
      runEpoch: 1,
      append: async (req: StreamAppendRequest) => {
        appended.push(...req.records);
        return {
          sessionId: req.sessionId,
          runEpoch: req.runEpoch,
          accepted: req.records.length,
          duplicates: 0,
          lastGlobalSeq: appended.length,
        };
      },
    });

    const completed = await coordinator.completeTuiHandoff(sid, { pump });
    expect(completed.state).toBe('OAR_ACTIVE');
    expect(completed.syncedCount).toBe(2);
    expect(coordinator.isComposerLocked(sid)).toBe(false);

    expect(appended.map((r) => ({ oarSeq: r.oarSeq, kind: r.kind }))).toEqual([
      { oarSeq: 0, kind: 'user' },
      { oarSeq: 1, kind: 'assistant' },
    ]);

    // Finish the partial line and verify incremental read picks up only that line
    appendFileSync(transcriptPath, ' trailing"}\n', 'utf8');
    const tail = readIncrementalJsonlRecords(transcriptPath, completed.nextByteOffset);
    expect(tail.records).toHaveLength(1);
    expect(tail.records[0]?.kind).toBe('assistant');
    expect(tail.records[0]?.payload).toEqual({ text: 'partial trailing' });
  });
});
