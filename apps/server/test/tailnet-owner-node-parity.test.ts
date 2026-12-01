import { describe, expect, test } from 'vitest';
import { parseTailnetStatus } from '../src/services/tailnet-peers.js';
import { createTailscaleServe } from '../src/services/tailscale-serve.js';

const OWNER_ID = 42;
const LOGIN = 'owner@example.com';

const CASES: Array<{ name: string; tags: unknown; sharedIn: unknown; owned: boolean }> = [
  { name: 'untagged, tags absent', tags: undefined, sharedIn: undefined, owned: true },
  { name: 'untagged, tags null', tags: null, sharedIn: undefined, owned: true },
  { name: 'untagged, tags empty', tags: [], sharedIn: false, owned: true },
  { name: 'tagged', tags: ['tag:ci'], sharedIn: false, owned: false },
  { name: 'shared in', tags: [], sharedIn: true, owned: false },
  { name: 'malformed tags', tags: 'tag:ci', sharedIn: false, owned: false },
];

function statusWith(tags: unknown, sharedIn: unknown) {
  return {
    BackendState: 'Running',
    Self: { ID: 'self', HostName: 'server', UserID: OWNER_ID, TailscaleIPs: ['100.64.0.1'] },
    Peer: {
      peer: {
        ID: 'peer',
        HostName: 'peer',
        OS: 'linux',
        Online: true,
        UserID: OWNER_ID,
        TailscaleIPs: ['100.64.0.2'],
        ...(tags === undefined ? {} : { Tags: tags }),
        ...(sharedIn === undefined ? {} : { ShareeNode: sharedIn }),
      },
    },
  };
}

async function whoisLogin(tags: unknown, sharedIn: unknown): Promise<string | null> {
  const reply = JSON.stringify({
    Node: { Tags: tags, Hostinfo: sharedIn === undefined ? {} : { ShareeNode: sharedIn } },
    UserProfile: { LoginName: LOGIN },
  });
  const serve = createTailscaleServe({
    environmentId: 'env',
    listenPort: 1,
    recordPath: '/nonexistent/record.json',
    findCli: () => '/usr/bin/tailscale',
    run: async (_bin, args) =>
      args.includes('whois')
        ? { code: 0, stdout: reply, stderr: '' }
        : { code: 0, stdout: JSON.stringify({ BackendState: 'Running' }), stderr: '' },
  });
  return serve.whois('100.64.0.2');
}

describe('one owner-node predicate for sign-in and discovery', () => {
  test.each(CASES)('$name', async ({ tags, sharedIn, owned }) => {
    const offered = parseTailnetStatus(statusWith(tags, sharedIn))?.peers.length === 1;
    const signedIn = (await whoisLogin(tags, sharedIn)) !== null;
    expect({ offered, signedIn }).toEqual({ offered: owned, signedIn: owned });
  });
});
