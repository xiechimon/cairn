import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { type AgentSessionHandle, COORDINATOR_COMPACT_AT, type StepEvent } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import {
  buildClaudeSdkOptions,
  type ClaudeCodeBackendOpts,
  createClaudeCodeBackend,
  sdkTranscriptPath,
} from '../src/backend/claude-code.js';
import { hostToolContent } from '../src/backend/host-tool-content.js';
import { testTempDir } from './test-temp-dir.js';

const FAKE_CLAUDE = resolve(__dirname, 'fixtures/fake-claude.mjs');
const FAKE_STOP = resolve(__dirname, 'fixtures/fake-claude-stop.mjs');

const dirs: string[] = [];
const spawned: number[] = [];

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

async function* idle(): AsyncGenerator<never> {
  await new Promise(() => {});
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface Pids {
  cli: number;
  background: number;
}

interface StopSession {
  handle: AgentSessionHandle;
  events: StepEvent[];
  pids: Pids;
  drained: Promise<{ cliAlive: boolean; backgroundAlive: boolean }>;
}

async function startStopSession(
  mode: 'work' | 'stubborn' | 'finish',
  opts: Partial<ClaudeCodeBackendOpts> = {},
): Promise<StopSession> {
  const dir = makeTestTempDir('claude-stop-');
  dirs.push(dir);
  const pidFile = join(dir, 'pids.json');
  const handle = await createClaudeCodeBackend({
    executablePath: FAKE_STOP,
    ...opts,
  }).createSession({
    provider: { kind: 'http', providerId: 'claude-code' },
    modelId: 'claude-sonnet-5-5',
    cwd: dir,
    prompt: 'start the dev server in the background',
    env: { FAKE_STOP_MODE: mode, FAKE_STOP_PIDS: pidFile },
  });
  const events: StepEvent[] = [];
  let pids: Pids | null = null;
  const drained = (async () => {
    for await (const event of handle.events) events.push(event);
    const seen = pids as Pids | null;
    return {
      cliAlive: seen !== null && alive(seen.cli),
      backgroundAlive: seen !== null && alive(seen.background),
    };
  })();
  const deadline = Date.now() + 15_000;
  while (!events.some((event) => event.type === 'bg_task') || !existsSync(pidFile)) {
    if (Date.now() > deadline) throw new Error('fake claude never started its background command');
    await new Promise((r) => setTimeout(r, 20));
  }
  pids = JSON.parse(readFileSync(pidFile, 'utf8')) as Pids;
  spawned.push(pids.background, pids.cli);
  return { handle, events, pids, drained };
}

function cliProjectSlug(resolved: string): string {
  const flat = resolved.replace(/[^a-zA-Z0-9]/g, '-');
  if (flat.length <= 200) return flat;
  let hash = 0;
  for (let i = 0; i < resolved.length; i++) {
    hash = ((hash << 5) - hash + resolved.charCodeAt(i)) | 0;
  }
  return `${flat.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('rest of a picture'),
]).toString('base64');

const attachment = (mimeType: string, content: string, encoding = 'base64') =>
  JSON.stringify({ mimeType, encoding, content });

describe('Claude Code spawn, stop settle, and coordinator compaction', () => {
  test('a Coordinator session on the bundled Claude Code auto-compacts at the product threshold', async () => {
    const home = makeTestTempDir('cairn-claude-compact-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const options = buildClaudeSdkOptions({
      cwd: home,
      modelId: 'claude-opus-5-5',
      resumeId: null,
      sessionId: '00000000-0000-4000-8000-00000000c0de',
      disallowedTools: [],
      mcpServers: {},
      lockedDown: false,
      compactAt: COORDINATOR_COMPACT_AT,
      abortController: new AbortController(),
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_API_KEY: 'sk-ant-probe-not-a-key',
      },
    });
    const session = query({ prompt: idle(), options });
    try {
      const usage = await session.getContextUsage({ detail: 'summary' });
      expect(usage.isAutoCompactEnabled).toBe(true);
      expect(usage.autoCompactThreshold).toBe(COORDINATOR_COMPACT_AT);
    } finally {
      session.close();
      releaseTestTempDir(home);
    }
  }, 60_000);

  test('a stored setup-token reaches the real claude spawn path and the task edits its workspace', async () => {
    const dir = makeTestTempDir('fake-claude-');
    dirs.push(dir);
    const log = join(dir, 'log');
    const token = 'sk-ant-oat01-synthetic-token';
    const handle = await createClaudeCodeBackend({ executablePath: FAKE_CLAUDE }).createSession({
      provider: { kind: 'http', providerId: 'claude-code' },
      modelId: 'claude-sonnet-5-5',
      cwd: dir,
      prompt: 'do the thing',
      env: { CLAUDE_CODE_OAUTH_TOKEN: token, FAKE_CLAUDE_LOG: log },
    });
    const events: StepEvent[] = [];
    for await (const event of handle.events) {
      events.push(event);
      if (event.type === 'done' || event.type === 'error') break;
    }
    expect(events.at(-1)?.type).toBe('done');
    const seen = JSON.parse(readFileSync(log, 'utf8').trim());
    expect(seen).toMatchObject({
      via: 'env',
      tokenSha: createHash('sha256').update(token).digest('hex').slice(0, 12),
      apiKey: '',
      authToken: '',
    });
    expect(existsSync(join(dir, 'fake-claude-edit.txt'))).toBe(true);
  });

  test('stop returns only after the Claude Code process exited and its background command was killed', async () => {
    const session = await startStopSession('work');
    expect(alive(session.pids.background)).toBe(true);

    await session.handle.stop();

    expect(alive(session.pids.cli)).toBe(false);
    expect(alive(session.pids.background)).toBe(false);
    expect(await session.drained).toEqual({ cliAlive: false, backgroundAlive: false });
    expect(
      session.events.flatMap((event) => (event.type === 'bg_task' ? [event.task.status] : [])),
    ).toEqual(['running', 'stopped']);
  }, 30_000);

  test('a Claude Code process that ignores end of input and SIGTERM is killed, and stop still settles', async () => {
    const session = await startStopSession('stubborn', {
      settleTimeouts: { interruptMs: 200, exitGraceMs: 300, killGraceMs: 300 },
    });

    const started = Date.now();
    await session.handle.stop();

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(alive(session.pids.cli)).toBe(false);
    expect(alive(session.pids.background)).toBe(false);
    expect(await session.drained).toEqual({ cliAlive: false, backgroundAlive: false });
  }, 30_000);

  test('a session that ends on its own reaps the background command Claude Code left behind before its events end', async () => {
    const session = await startStopSession('finish');

    expect(await session.drained).toEqual({ cliAlive: false, backgroundAlive: false });
    expect(session.events.some((event) => event.type === 'done')).toBe(true);
  }, 30_000);
});

describe('hostToolContent', () => {
  test('an image attachment whose bytes match its type becomes an image block', () => {
    expect(hostToolContent('attachment', attachment('image/png', png))).toEqual([
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);
    expect(hostToolContent('read_file', attachment('image/png', png))).toEqual([
      { type: 'image', data: png, mimeType: 'image/png' },
    ]);
  });

  test('an image the provider would reject is described in text instead of sent', () => {
    const wrongType = hostToolContent('attachment', attachment('image/jpeg', png));
    expect(wrongType).toEqual([{ type: 'text', text: 'This attachment is not a readable image.' }]);
    expect(hostToolContent('attachment', attachment('image/png', ''))[0]).toMatchObject({
      type: 'text',
    });
    expect(
      hostToolContent(
        'attachment',
        attachment('image/png', Buffer.from('plain').toString('base64')),
      ),
    ).toEqual([{ type: 'text', text: 'This attachment is not a readable image.' }]);
    const huge = hostToolContent(
      'attachment',
      attachment('image/png', 'A'.repeat(4 * 1024 * 1024 + 1)),
    );
    expect(huge).toHaveLength(1);
    expect((huge[0] as { text: string }).text.length).toBeLessThan(200);
  });

  test('text attachments, other tools and non-JSON results stay text', () => {
    const textFile = attachment('text/plain', 'hi', 'utf8');
    expect(hostToolContent('attachment', textFile)).toEqual([{ type: 'text', text: textFile }]);
    const image = attachment('image/png', png);
    expect(hostToolContent('todos', image)).toEqual([{ type: 'text', text: image }]);
    expect(hostToolContent('attachment', 'not json')).toEqual([{ type: 'text', text: 'not json' }]);
  });
});

describe('sdkTranscriptPath path resolution (A7 resume preflight)', () => {
  test('failure mode 10: slug of a symlinked cwd = slug of the real path', () => {
    const real = testTempDir('cairn-cc-path-');
    const link = join(testTempDir('daemon-cwd-'), `cairn-cc-link-${randomUUID()}`);
    symlinkSync(real, link);
    const throughLink = sdkTranscriptPath(link, 'sess-1');
    const direct = sdkTranscriptPath(real, 'sess-1');
    expect(throughLink).toBe(direct);
    expect(sdkTranscriptPath(link, 'sess-1')).toContain('sess-1.jsonl');
  });

  test('failure mode 11: missing cwd does not throw (path joined as-is, miss decided by existence)', () => {
    expect(() =>
      sdkTranscriptPath(join(testTempDir('daemon-cwd-'), `no-such-${randomUUID()}`), 'sess-1'),
    ).not.toThrow();
  });

  test('failure mode 12: non-alphanumeric cwd characters replaced with - per the CLI rule', () => {
    const parent = testTempDir('cairn-cc-slug-');
    const cwd = join(parent, 'dot.hidden_dir');
    mkdirSync(cwd);
    const resolved = realpathSync(cwd);
    const sessionId = 'sess-slug';
    const slug = resolved.replace(/[^a-zA-Z0-9]/g, '-');
    const slashOnly = resolved.replaceAll('/', '-');
    expect(slug).not.toBe(slashOnly);
    expect(sdkTranscriptPath(cwd, sessionId)).toBe(
      join(homedir(), '.claude', 'projects', slug, `${sessionId}.jsonl`),
    );
  });

  test('failure mode 13: sanitized cwd over 200 truncated with a path hash appended', () => {
    const parent = testTempDir('cairn-cc-long-');
    const cwd = join(parent, 'p'.repeat(220));
    mkdirSync(cwd);
    const resolved = realpathSync(cwd);
    const flat = resolved.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionId = 'sess-long';
    expect(flat.length).toBeGreaterThan(200);
    const slug = cliProjectSlug(resolved);
    expect(slug.length).toBeLessThan(flat.length);
    expect(sdkTranscriptPath(cwd, sessionId)).toBe(
      join(homedir(), '.claude', 'projects', slug, `${sessionId}.jsonl`),
    );
  });

  test('failure mode 14: config dir overrides a valid project name; invalid names and missing config dir do not override', () => {
    const parent = testTempDir('cairn-cc-over-');
    const cwd = join(parent, 'dot.hidden_dir');
    mkdirSync(cwd);
    const resolved = realpathSync(cwd);
    const sessionId = 'sess-over';
    const configDir = join(parent, 'claude-config');
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    const prevName = process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
    try {
      process.env.CLAUDE_CONFIG_DIR = configDir;
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'resume_ok-1';
      expect(sdkTranscriptPath(cwd, sessionId)).toBe(
        join(configDir.normalize('NFC'), 'projects', 'resume_ok-1', `${sessionId}.jsonl`),
      );

      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'bad.name';
      expect(sdkTranscriptPath(cwd, sessionId)).toBe(
        join(
          configDir.normalize('NFC'),
          'projects',
          cliProjectSlug(resolved),
          `${sessionId}.jsonl`,
        ),
      );

      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'CON';
      expect(sdkTranscriptPath(cwd, sessionId)).toBe(
        join(
          configDir.normalize('NFC'),
          'projects',
          cliProjectSlug(resolved),
          `${sessionId}.jsonl`,
        ),
      );

      delete process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CODE_PROJECT_DIR_NAME = 'resume_ok-1';
      expect(sdkTranscriptPath(cwd, sessionId)).toBe(
        join(homedir(), '.claude', 'projects', cliProjectSlug(resolved), `${sessionId}.jsonl`),
      );
    } finally {
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
      if (prevName === undefined) delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
      else process.env.CLAUDE_CODE_PROJECT_DIR_NAME = prevName;
    }
  });
});
