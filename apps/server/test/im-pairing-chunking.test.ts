import { describe, expect, test, vi } from 'vitest';
import { imPairingRequest } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { chunkMarkdownCodeFenceSafe } from '../src/services/im/chunking.js';
import { createImService } from '../src/services/im/core.js';
import {
  generatePairingCode,
  isValidPairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_TTL_MS,
  PAIRING_MAX_PENDING,
} from '../src/services/im/pairing.js';
import type {
  ImAdapter,
  ImConnectionHandlers,
  ImEnv,
  ImLiveSession,
  ImOutboundMessage,
} from '../src/services/im/types.js';
import { bootServer } from './helpers.js';

function fakeImEnv(): ImEnv {
  return {
    fetch: (() => Promise.reject(new Error('offline'))) as typeof fetch,
    now: () => Date.now(),
    sleep: async () => {},
    connectSocket: () => {
      throw new Error('not used');
    },
  };
}

function fakeSlackSetup() {
  let handlers: ImConnectionHandlers | null = null;
  const sent: ImOutboundMessage[] = [];
  const reactions: { chatKey: string; messageRef: string; emoji: string; action: string }[] = [];
  const statuses: { chatKey: string; text: string }[] = [];
  const cleared: string[] = [];

  const session: ImLiveSession = {
    send: async (msg) => {
      sent.push(msg);
    },
    react: async (chatKey, messageRef, emoji, action) => {
      reactions.push({ chatKey, messageRef, emoji, action });
    },
    postStatus: async (chatKey, text) => {
      statuses.push({ chatKey, text });
      return { chatKey, messageRef: `status-${statuses.length}`, text };
    },
    clearStatus: async (ref) => {
      cleared.push(ref.messageRef);
    },
    stop: async () => {},
  };

  const adapter: ImAdapter = {
    platform: 'slack',
    check: async () => ({ ok: true, accountLabel: 'Test Workspace' }),
    connect: async (_fields, h) => {
      handlers = h;
      h.onStatus('ready');
      return session;
    },
  };

  return {
    adapter,
    sent,
    reactions,
    statuses,
    cleared,
    emitMessage: (msg: Parameters<ImConnectionHandlers['onMessage']>[0]) => {
      if (!handlers) throw new Error('adapter not connected');
      handlers.onMessage(msg);
    },
  };
}

describe('chunkMarkdownCodeFenceSafe', () => {
  test('splits long fenced code blocks while closing and reopening fences', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `const line_${i} = ${i};`);
    const md = `Intro text\n\n\`\`\`ts\n${lines.join('\n')}\n\`\`\`\n\nOutro text`;
    const chunks = chunkMarkdownCodeFenceSafe(md, 140);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(140);
      // Every chunk must have balanced ``` fences.
      const fenceCount = (chunk.match(/^```/gm) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }
    expect(chunks[0]).toContain('```ts\n');
    expect(chunks[0]?.endsWith('```')).toBe(true);
    expect(chunks[1]?.startsWith('```ts\n')).toBe(true);
    expect(chunks.at(-1)).toContain('Outro text');
  });

  test('supports tilde fences and short text without modification', () => {
    expect(chunkMarkdownCodeFenceSafe('hello world', 100)).toEqual(['hello world']);
    expect(chunkMarkdownCodeFenceSafe('', 100)).toEqual([]);

    const md = `~~~\n${'abcdef\n'.repeat(20)}~~~`;
    const chunks = chunkMarkdownCodeFenceSafe(md, 60);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(60);
      const tildes = (chunk.match(/^~~~/gm) ?? []).length;
      expect(tildes % 2).toBe(0);
    }
  });
});

describe('IM pairing code, TTL, limit, and allowlist', () => {
  test('generates 8-char non-ambiguous pairing codes', () => {
    for (let i = 0; i < 20; i++) {
      const code = generatePairingCode();
      expect(code).toHaveLength(8);
      expect(isValidPairingCode(code)).toBe(true);
      for (const ch of code) {
        expect(PAIRING_CODE_ALPHABET).toContain(ch);
        expect('0O1Il').not.toContain(ch);
      }
    }
    expect(isValidPairingCode('ABCD1234')).toBe(false); // contains '1'
    expect(isValidPairingCode('ABCD0EFG')).toBe(false); // contains '0'
  });

  test('enforces max 3 pending requests, 1h TTL, and code approval', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
    });

    const _conn = await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });

    // 3 pending requests allowed; 4th is dropped.
    for (let i = 1; i <= PAIRING_MAX_PENDING + 1; i++) {
      fake.emitMessage({
        chat: { key: `D${i}`, kind: 'direct', title: null },
        sender: { id: `U${i}`, name: `User ${i}` },
        text: 'hello',
        images: [],
        files: [],
        messageId: `m-${i}`,
        mentioned: false,
      });
    }

    await vi.waitFor(() => {
      expect(fake.sent).toHaveLength(PAIRING_MAX_PENDING);
    });

    const pending = im.listPairingRequests(s.team.id);
    expect(pending).toHaveLength(PAIRING_MAX_PENDING);

    // Extract 8-char code from first pairing reply and approve it.
    const match = /\(([A-Z2-9]{8})\)/.exec(fake.sent[0]?.text ?? '');
    expect(match).not.toBeNull();
    const code = match?.[1] ?? '';
    expect(isValidPairingCode(code)).toBe(true);

    const approved = await im.approvePairingCode!(s.team.id, code);
    expect(approved.status).toBe('approved');
    expect(approved.senderId).toBe('U1');

    // Expire U2's request past 1h TTL and verify decidePairingRequest rejects with 410.
    const u2Req = pending.find((r) => r.senderId === 'U2');
    expect(u2Req).toBeDefined();
    const expiredAt = nowMs() - PAIRING_CODE_TTL_MS - 1_000;
    s.db
      .update(imPairingRequest)
      .set({ requestedAt: expiredAt })
      .where((await import('drizzle-orm')).eq(imPairingRequest.id, u2Req!.id))
      .run();

    await expect(im.decidePairingRequest(s.team.id, u2Req!.id, 'approved')).rejects.toMatchObject({
      status: 410,
    });

    await im.shutdown();
  });

  test('separates DM chat access from admin commands and honors owner allowlist', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
      ownerAllowlist: 'U-OWNER',
    });

    const conn = await im.createConnection(
      s.team.id,
      'slack',
      { appToken: 'xapp-1-test', botToken: 'xoxb-test' },
      {
        pairedSenders: [
          {
            id: 'U-DM-ONLY',
            name: 'Guest',
            chatKey: 'D-DM',
            addedAt: nowMs(),
            access: 'dm',
          },
        ],
      },
    );
    expect(conn.pairedSenders).toHaveLength(1);

    // DM-only user cannot run admin command `stop`.
    fake.emitMessage({
      chat: { key: 'D-DM', kind: 'direct', title: null },
      sender: { id: 'U-DM-ONLY', name: 'Guest' },
      text: 'stop',
      images: [],
      files: [],
      messageId: 'm-dm-stop',
      mentioned: false,
    });

    await vi.waitFor(() => {
      expect(fake.sent.some((m) => m.chatKey === 'D-DM' && /owner access/i.test(m.text))).toBe(
        true,
      );
    });

    // Allowlisted owner ID can run admin command `stop` without prior pairing row.
    fake.emitMessage({
      chat: { key: 'D-OWNER', kind: 'direct', title: null },
      sender: { id: 'U-OWNER', name: 'Owner' },
      text: 'stop',
      images: [],
      files: [],
      messageId: 'm-owner-stop',
      mentioned: false,
    });

    await vi.waitFor(() => {
      expect(fake.sent.some((m) => m.chatKey === 'D-OWNER' && !/owner access/i.test(m.text))).toBe(
        true,
      );
    });

    await im.shutdown();
  });
});

describe('3-step non-streaming IM reply contract', () => {
  test('adds pickup reaction immediately and only posts status card after delay', async () => {
    const s = bootServer();
    const fake = fakeSlackSetup();
    const im = createImService({
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      env: fakeImEnv(),
      adapters: { slack: fake.adapter },
      ownerAllowlist: 'U-OWNER',
      publicUrl: 'https://cairn.example.com',
      statusCardDelayMs: 120,
    });

    await im.createConnection(s.team.id, 'slack', {
      appToken: 'xapp-1-test',
      botToken: 'xoxb-test',
    });

    fake.emitMessage({
      chat: { key: 'D-OWNER', kind: 'direct', title: null },
      sender: { id: 'U-OWNER', name: 'Owner' },
      text: 'Analyze this repo',
      images: [],
      files: [],
      messageId: 'm-1',
      mentioned: false,
    });

    // Step 1: pickup reaction immediately, NO status card yet.
    await vi.waitFor(() => {
      expect(fake.reactions).toContainEqual({
        chatKey: 'D-OWNER',
        messageRef: 'm-1',
        emoji: 'eyes',
        action: 'add',
      });
    });
    expect(fake.statuses).toHaveLength(0);

    // Step 2: after delay (>15s in prod, 30ms in test), deep-link status card is posted.
    await vi.waitFor(() => {
      expect(fake.statuses).toHaveLength(1);
    });
    expect(fake.statuses[0]?.text).toContain('https://cairn.example.com/?thread=');

    await im.shutdown();
  });
});
