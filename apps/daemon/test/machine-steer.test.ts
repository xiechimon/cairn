import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentBackend, DeliveredImage, MachineSteerResponse, StepEvent } from '@cairn/shared';
import { formatAttachmentToken } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { PI_CAPABILITIES } from '../src/backend/pi.js';
import { MachineClient } from '../src/machine-client.js';
import { boot, CLAIMED, FakeMachineApi, waitFor } from './machine-loop-harness.js';

describe('steer delivery (W3 #279: event → fetch-ack → AgentSessionHandle.steer)', () => {
  function gatedBackend(steered: string[]) {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const backend: AgentBackend = {
      capabilities: PI_CAPABILITIES,
      async createSession() {
        return {
          sessionId: 'pi-sess-steer',
          events: (async function* () {
            yield { type: 'text_delta', text: '跑着' } as StepEvent;
            await gate;
            yield { type: 'done', usage: [] } as StepEvent;
          })(),
          async steer(text: string) {
            steered.push(text);
          },
          async stop() {},
          usage: () => [],
        };
      },
      async continueSession() {
        throw new Error('unused in steer tests');
      },
    };
    return { backend, release };
  }

  test('steer event → fetch-ack → handle.steer(text) on the running session', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = '顺便把测试也补上';
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => steered.length === 1);
    expect(steered).toEqual(['顺便把测试也补上']);
    expect(api.calls).toContain('steer:s1');
    await waitFor(() => api.calls.includes('steer-ack:s1'));
    release();
    await handle.stop();
    await handle.done;
  });

  test('the fetch steerSentAt is echoed back in the ack so the server can settle its ledger row', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = '顺便把测试也补上';
    api.steerSentAt = 1234;
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => api.steerAckBodies.length === 1);
    expect(steered).toEqual(['顺便把测试也补上']);
    expect(api.steerAckBodies[0]).toEqual({ steerSentAt: 1234 });
    release();
    await handle.stop();
    await handle.done;
  });

  test('a replayed fetch carrying the same steerSentAt re-acks without re-injecting the text', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = '顺便把测试也补上';
    api.steerSentAt = 1234;
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => api.steerAckBodies.length === 1);
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => api.steerAckBodies.length === 2);
    expect(steered).toEqual(['顺便把测试也补上']);
    expect(api.steerAckBodies[1]).toEqual({ steerSentAt: 1234 });
    release();
    await handle.stop();
    await handle.done;
  });

  test('a push-channel reconnect re-fetches steer and stop for every live step', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = '断线期间的插话';
    api.steerSentAt = 77;
    api.stopResponse = null;
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.failStream?.();
    await waitFor(() => steered.length === 1, 10_000);
    expect(steered).toEqual(['断线期间的插话']);
    expect(api.calls).toContain('steer:s1');
    expect(api.calls).toContain('stop:s1');
    release();
    await handle.stop();
    await handle.done;
  });

  test('a repeated stop event stops the live session only once', async () => {
    const api = new FakeMachineApi();
    api.stopResponse = false;
    let stopped = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const backend: AgentBackend = {
      capabilities: PI_CAPABILITIES,
      async createSession() {
        return {
          sessionId: 'pi-sess-stop',
          events: (async function* () {
            yield { type: 'text_delta', text: '跑着' } as StepEvent;
            await gate;
            yield { type: 'done', usage: [] } as StepEvent;
          })(),
          async steer() {},
          async stop() {
            stopped += 1;
          },
          usage: () => [],
        };
      },
      async continueSession() {
        throw new Error('unused in steer tests');
      },
    };
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'stop', stepId: 's1' });
    await waitFor(() => lines.some((line) => line.includes('stop delivered')));
    api.onStreamEvent?.({ type: 'stop', stepId: 's1' });
    await waitFor(() => api.calls.filter((call) => call === 'stop:s1').length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).toBe(1);
    release();
    await handle.stop();
    await handle.done;
  });

  test('the model consumption acknowledgment settles before the daemon reports done', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = 'Read this supplement';
    let acknowledge: () => void = () => {};
    let acknowledging = false;
    const gate = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const originalAck = api.steerAck.bind(api);
    api.steerAck = async (stepId, body) => {
      acknowledging = true;
      await gate;
      await originalAck(stepId, body);
    };
    const { backend, release } = gatedBackend([]);
    const { handle, lines } = await boot({ api, backend });
    try {
      await waitFor(() => api.parked !== null);
      api.parked?.(CLAIMED);
      await waitFor(() => lines.some((line) => line.includes('new session conv-1')));
      api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
      await waitFor(() => acknowledging);
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect.soft(api.doneBodies).toHaveLength(0);
      acknowledge();
      await waitFor(() => api.doneBodies.length === 1);
      expect(api.calls.indexOf('steer-ack:s1')).toBeLessThan(api.calls.indexOf('done:s1:success'));
    } finally {
      acknowledge();
      release();
      await handle.stop();
      await handle.done;
    }
  });

  test('failure mode: the turn ends while steer attachments download → dropped after the download, never acked', async () => {
    const api = new FakeMachineApi();
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const token = formatAttachmentToken('shot.png', 't1/id1.png');
    api.steerResponse = `补一张图\n\n${token}`;
    let downloadStarted = false;
    let releaseDownload: () => void = () => {};
    const downloadGate = new Promise<void>((r) => {
      releaseDownload = r;
    });
    api.attachment = async (stepId: string, attachmentId: string) => {
      api.attachmentCalls.push(`${stepId}:${attachmentId}`);
      downloadStarted = true;
      await downloadGate;
      return {
        fileName: 'shot.png',
        mimeType: 'image/png',
        sizeBytes: png.byteLength,
        contentBase64: png.toString('base64'),
      };
    };
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => downloadStarted);
    release();
    await waitFor(() => api.doneBodies.length === 1);
    releaseDownload();
    await waitFor(() => lines.some((l) => l.includes('steer dropped (no live session)')));
    expect(steered).toHaveLength(0);
    expect(api.calls).not.toContain('steer-ack:s1');
    await handle.stop();
    await handle.done;
  });

  test('failure mode: steer arriving while final uploads run (session already ended) is dropped and never acked', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = '补一句';
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    let uploadStarted = false;
    let releaseUpload: () => void = () => {};
    const uploadGate = new Promise<void>((r) => {
      releaseUpload = r;
    });
    const uploadUrls = api.uploadUrls.bind(api);
    api.uploadUrls = async (stepId: string) => {
      uploadStarted = true;
      await uploadGate;
      return uploadUrls(stepId);
    };
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    release();
    await waitFor(() => uploadStarted);
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => lines.some((l) => l.includes('steer dropped (no live session)')));
    expect(steered).toHaveLength(0);
    expect(api.calls).not.toContain('steer-ack:s1');
    releaseUpload();
    await waitFor(() => api.doneBodies.length === 1);
    await handle.stop();
    await handle.done;
  });

  test('failure mode: empty fetch (server gate rejected / old step dropped) → no steer, no crash', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = null;
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => api.calls.includes('steer:s1'));
    await new Promise((r) => setTimeout(r, 50));
    expect(steered).toEqual([]);
    release();
    await handle.stop();
    await handle.done;
  });

  test('steer text carries full-line image tokens → parsed and downloaded → handle.steer(expanded text, images) (#730)', async () => {
    const api = new FakeMachineApi();
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    api.attachments.id1 = {
      fileName: 'shot.png',
      mimeType: 'image/png',
      sizeBytes: png.byteLength,
      contentBase64: png.toString('base64'),
    };
    const token = formatAttachmentToken('shot.png', 't1/id1.png');
    api.steerResponse = `补一张图\n\n${token}`;
    const steered: { text: string; images?: readonly DeliveredImage[] }[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const backend: AgentBackend = {
      capabilities: PI_CAPABILITIES,
      async createSession() {
        return {
          sessionId: 'pi-sess-steer-img',
          events: (async function* () {
            yield { type: 'text_delta', text: '跑着' } as StepEvent;
            await gate;
            yield { type: 'done', usage: [] } as StepEvent;
          })(),
          async steer(text: string, images?: readonly DeliveredImage[]) {
            steered.push({ text, images });
          },
          async stop() {},
          usage: () => [],
        };
      },
      async continueSession() {
        throw new Error('unused');
      },
    };
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => steered.length === 1);
    expect(steered[0]!.text).toContain('[image attached: shot.png]');
    expect(steered[0]!.text).not.toContain('attachment:t1/id1.png');
    expect(steered[0]!.images).toEqual([{ data: png.toString('base64'), mimeType: 'image/png' }]);
    expect(api.attachmentCalls).toEqual(['s1:id1']);
    release();
    await handle.stop();
    await handle.done;
  });

  test('failure mode (#730 liveness checked before download): no running handle → dropped after fetch, no bytes wasted', async () => {
    const api = new FakeMachineApi();
    const token = formatAttachmentToken('shot.png', 't1/id1.png');
    api.steerResponse = `补一张图\n\n${token}`;
    api.attachments.id1 = {
      fileName: 'shot.png',
      mimeType: 'image/png',
      sizeBytes: 4,
      contentBase64: 'AAAA',
    };
    const steered: { text: string; images?: readonly DeliveredImage[] }[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const backend: AgentBackend = {
      capabilities: PI_CAPABILITIES,
      async createSession() {
        return {
          sessionId: 'pi-sess-steer-dead',
          events: (async function* () {
            yield { type: 'text_delta', text: '跑着' } as StepEvent;
            await gate;
            yield { type: 'done', usage: [] } as StepEvent;
          })(),
          async steer(text: string, images?: readonly DeliveredImage[]) {
            steered.push({ text, images });
          },
          async stop() {},
          usage: () => [],
        };
      },
      async continueSession() {
        throw new Error('unused');
      },
    };
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    release();
    await waitFor(() => api.doneBodies.length === 1);
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => lines.some((l) => l.includes('steer dropped (no live session)')));
    expect(api.attachmentCalls).toHaveLength(0);
    expect(steered).toHaveLength(0);
    expect(api.calls).not.toContain('steer-ack:s1');
    await handle.stop();
    await handle.done;
  });

  test('failure mode (#730 step must not crash): image download 409 inside steer → annotated in the steer text, zero images, loop survives', async () => {
    const api = new FakeMachineApi();
    const token = formatAttachmentToken('shot.png', 't1/id1.png');
    api.steerResponse = `补一张图\n\n${token}`;
    api.attachments.id1 = new Error('machine api 409: attachment id1 not ready (pending)');
    const steered: { text: string; images?: readonly DeliveredImage[] }[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const backend: AgentBackend = {
      capabilities: PI_CAPABILITIES,
      async createSession() {
        return {
          sessionId: 'pi-sess-steer-fail',
          events: (async function* () {
            yield { type: 'text_delta', text: '跑着' } as StepEvent;
            await gate;
            yield { type: 'done', usage: [] } as StepEvent;
          })(),
          async steer(text: string, images?: readonly DeliveredImage[]) {
            steered.push({ text, images });
          },
          async stop() {},
          usage: () => [],
        };
      },
      async continueSession() {
        throw new Error('unused');
      },
    };
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => steered.length === 1);
    expect(steered[0]!.text).toContain(token);
    expect(steered[0]!.text).toContain('不可用');
    expect(steered[0]!.images ?? []).toHaveLength(0);
    release();
    await handle.stop();
    await handle.done;
  });

  test.each([true, false])(
    'degraded step (#1671, initial image=%s): steering materializes unread images for a text-only model',
    async (initialImage) => {
      const transcriptRows: { role: string; content: unknown }[] = [];
      const api = Object.assign(new FakeMachineApi(), {
        async transcriptRow(_stepId: string, row: { role: string; content: unknown }) {
          transcriptRows.push(row);
        },
      });
      const png = Buffer.from('89504e470d0a1a0a', 'hex');
      api.attachments.id1 = {
        fileName: 'shot.png',
        mimeType: 'image/png',
        sizeBytes: png.byteLength,
        contentBase64: png.toString('base64'),
      };
      const token = formatAttachmentToken('shot.png', 't1/id1.png');
      const claimed: typeof CLAIMED = {
        ...CLAIMED,
        todo: { ...CLAIMED.todo!, spec: initialImage ? `写一行探针\n\n${token}` : '写一行探针' },
      };
      api.steerResponse = `再看一眼这张图\n\n${token}`;
      const steered: { text: string; images?: readonly DeliveredImage[] }[] = [];
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let probes = 0;
      const backend: AgentBackend = {
        capabilities: PI_CAPABILITIES,
        async createSession() {
          return {
            sessionId: 'pi-sess-steer-novision',
            events: (async function* () {
              yield { type: 'text_delta', text: '跑着' } as StepEvent;
              await gate;
              yield { type: 'done', usage: [] } as StepEvent;
            })(),
            async steer(text: string, images?: readonly DeliveredImage[]) {
              steered.push({ text, images });
            },
            async stop() {},
            usage: () => [],
          };
        },
        async continueSession() {
          throw new Error('unused');
        },
        async modelSupportsImages() {
          probes += 1;
          return !initialImage && probes === 1 ? null : false;
        },
      };
      const { handle, lines } = await boot({ api, backend });
      await waitFor(() => api.parked !== null);
      api.parked?.(claimed);
      await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
      if (initialImage)
        await waitFor(() => lines.some((l) => l.includes('image attachment not delivered inline')));
      expect(api.attachmentCalls).toHaveLength(initialImage ? 1 : 0);
      api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
      await waitFor(() => steered.length === 1);
      expect(steered[0]!.text).toContain(token);
      expect(steered[0]!.text).toContain('已保存为本地文件');
      expect(steered[0]!.text).toContain('tesseract');
      expect(steered[0]!.text).not.toContain('[image attached:');
      expect(steered[0]!.images ?? []).toHaveLength(0);
      expect(api.attachmentCalls).toHaveLength(initialImage ? 2 : 1);
      expect(transcriptRows).toContainEqual(
        expect.objectContaining({
          role: 'system',
          content: expect.stringContaining('图片未被模型读取'),
        }),
      );
      release();
      await handle.stop();
      await handle.done;
      expect(api.uploads.flatMap(({ body }) => body.messages)).toContainEqual(
        expect.objectContaining({
          role: 'system',
          content: expect.stringContaining('追加消息中的'),
        }),
      );
    },
  );

  test('failure mode: no running handle after the step closed → dropped even on successful fetch, no crash (log line + loop survives)', async () => {
    const api = new FakeMachineApi();
    api.steerResponse = '晚到的补充';
    const steered: string[] = [];
    const { backend, release } = gatedBackend(steered);
    const { handle, lines } = await boot({ api, backend });
    await waitFor(() => api.parked !== null);
    api.parked?.(CLAIMED);
    await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
    release();
    await waitFor(() => api.doneBodies.length === 1);
    api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
    await waitFor(() => lines.some((l) => l.includes('steer dropped (no live session)')));
    expect(steered).toEqual([]);
    await handle.stop();
    await handle.done;
  });
});

describe('steer batches: interruptions sent while the model works are read together', () => {
  test('the client asks for batches and acknowledges exactly the messages of its batch', async () => {
    const requests: { url: string; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        requests.push({ url: req.url ?? '', body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            req.method === 'GET'
              ? { content: 'ok\n\n即可', messageIds: ['m1', 'm2'] }
              : { ok: true },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const client = new MachineClient({ serverUrl: `http://127.0.0.1:${port}` });
      const fetched = await client.steer('s 1');
      expect(fetched).toEqual({ content: 'ok\n\n即可', messageIds: ['m1', 'm2'] });
      await client.steerAck('s 1', { messageIds: fetched.messageIds });
      expect(requests[0]?.url).toBe('/api/machine/steer?stepId=s%201&batches=1');
      expect(requests[1]?.url).toBe('/api/machine/steer/ack?stepId=s%201');
      expect(JSON.parse(requests[1]?.body ?? '')).toEqual({ messageIds: ['m1', 'm2'] });
    } finally {
      server.close();
    }
  });

  test('a second batch reaches the session before the first is read, and each ack names only its own messages', async () => {
    const api = new FakeMachineApi();
    const batches: MachineSteerResponse[] = [
      { content: '插话 A', messageIds: ['a'] },
      { content: '插话 B\n\n插话 C', messageIds: ['b', 'c'] },
    ];
    api.steer = async (stepId: string) => {
      api.calls.push(`steer:${stepId}`);
      return batches.shift() ?? { content: null };
    };
    const steered: string[] = [];
    const reads: (() => void)[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const backend: AgentBackend = {
      capabilities: PI_CAPABILITIES,
      async createSession() {
        return {
          sessionId: 'claude-sess-batch',
          events: (async function* () {
            yield { type: 'text_delta', text: '跑着' } as StepEvent;
            await gate;
            yield { type: 'done', usage: [] } as StepEvent;
          })(),
          steer(text: string) {
            steered.push(text);
            return new Promise<void>((resolve) => {
              reads.push(resolve);
            });
          },
          async stop() {},
          usage: () => [],
        };
      },
      async continueSession() {
        throw new Error('unused in steer tests');
      },
    };
    const { handle, lines } = await boot({ api, backend });
    try {
      await waitFor(() => api.parked !== null);
      api.parked?.(CLAIMED);
      await waitFor(() => lines.some((line) => line.includes('new session conv-1')));
      api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
      await waitFor(() => steered.length === 1);
      api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
      await waitFor(() => steered.length === 2);
      expect(steered).toEqual(['插话 A', '插话 B\n\n插话 C']);
      expect(api.steerAckBodies).toEqual([]);
      for (const read of reads) read();
      await waitFor(() => api.steerAckBodies.length === 2);
      expect(api.steerAckBodies).toEqual([{ messageIds: ['a'] }, { messageIds: ['b', 'c'] }]);
    } finally {
      release();
      await handle.stop();
      await handle.done;
    }
  });

  describe('a backend that cannot read a steer mid-turn', () => {
    function deafBackend(events: { steered: string[]; stops: number }) {
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const backend: AgentBackend = {
        capabilities: { ...PI_CAPABILITIES, steering: false },
        async createSession() {
          return {
            sessionId: 'deaf-sess',
            events: (async function* () {
              yield { type: 'text_delta', text: '跑着' } as StepEvent;
              await gate;
              yield { type: 'done', usage: [] } as StepEvent;
            })(),
            async steer(text: string) {
              events.steered.push(text);
            },
            async stop() {
              events.stops += 1;
              release();
            },
            usage: () => [],
          };
        },
        async continueSession() {
          throw new Error('unused in steer tests');
        },
      };
      return { backend, release };
    }

    test('a Coordinator turn is ended when a message arrives, so a new turn answers it at once', async () => {
      const api = new FakeMachineApi();
      api.steerResponse = '咋不能回信息这时候';
      const events = { steered: [] as string[], stops: 0 };
      const { backend, release } = deafBackend(events);
      const { handle, lines } = await boot({ api, backend });
      await waitFor(() => api.parked !== null);
      api.parked?.({ ...CLAIMED, step: { ...CLAIMED.step, kind: 'chief' } });
      await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
      api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
      await waitFor(() => events.stops === 1);
      expect(events.steered).toEqual([]);
      expect(api.calls).not.toContain('steer-ack:s1');
      release();
      await handle.stop();
      await handle.done;
    });

    test('a worker step keeps running and leaves the message queued', async () => {
      const api = new FakeMachineApi();
      api.steerResponse = '顺便把测试也补上';
      const events = { steered: [] as string[], stops: 0 };
      const { backend, release } = deafBackend(events);
      const { handle, lines } = await boot({ api, backend });
      await waitFor(() => api.parked !== null);
      api.parked?.(CLAIMED);
      await waitFor(() => lines.some((l) => l.includes('new session conv-1')));
      api.onStreamEvent?.({ type: 'steer', stepId: 's1' });
      await waitFor(() => lines.some((l) => l.includes('steer left queued')));
      expect(events.stops).toBe(0);
      release();
      await handle.stop();
      await handle.done;
    });
  });
});
