import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { externalEffect, mailAccount } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  type ConnectorBrokerDeps,
  type ConnectorCallContext,
  executeConnectorToolCall,
} from '../src/services/connector-broker.js';
import type { OutgoingMail, SendMail } from '../src/services/mail-smtp.js';
import { newMcpOAuthState } from '../src/services/mcp-servers.js';
import { createSecret } from '../src/services/secrets.js';
import { bootServer } from './helpers.js';

describe('mail send is recorded before dispatch and replays on duplicate calls', () => {
  function mailWorld(sendMail: SendMail) {
    const s = bootServer();
    const accountId = newRecordId();
    const secret = createSecret(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, name: 'mail.smtp', value: 'pw' },
    );
    s.db
      .insert(mailAccount)
      .values({
        id: accountId,
        teamId: s.team.id,
        userId: s.user.id,
        provider: 'imap',
        mailbox: 'INBOX',
        status: 'watching',
        generation: 1,
        address: 'me@example.com',
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        secretId: secret.id,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const deps: ConnectorBrokerDeps = {
      db: s.db,
      mcp: {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath: `${s.reposDir}/absent-mcp.json`,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: newMcpOAuthState(),
      },
      reposDir: s.reposDir,
      hub: s.hub,
      convHub: s.convHub,
      user: s.user,
      sendMail,
    };
    const ctx: ConnectorCallContext = {
      teamId: s.team.id,
      threadId: 'thread-mail',
      scopeProjectId: null,
      mcpGrant: [],
    };
    return { s, deps, ctx };
  }

  const args = { to: 'boss@example.com', subject: 'hello', body: 'world' };

  test('an identical re-call after delivery does not send a second copy', async () => {
    const calls: OutgoingMail[] = [];
    const { s, deps, ctx } = mailWorld(async (_config, mail) => {
      calls.push(mail);
    });
    const first = await executeConnectorToolCall(deps, ctx, 'connector_cairn-mail__send', args);
    expect(JSON.parse(first)).toMatchObject({ sent: true });
    const second = await executeConnectorToolCall(deps, ctx, 'connector_cairn-mail__send', args);
    expect(JSON.parse(second)).toMatchObject({ sent: true });
    expect(calls).toHaveLength(1);
    s.dispose();
  });

  test('a send whose claim went stale answers unknown instead of resending', async () => {
    const calls: OutgoingMail[] = [];
    const { s, deps, ctx } = mailWorld(async (_config, mail) => {
      calls.push(mail);
    });
    await executeConnectorToolCall(deps, ctx, 'connector_cairn-mail__send', args);
    const row = s.db
      .select()
      .from(externalEffect)
      .all()
      .find((r) => r.kind === 'mail-send');
    expect(row).toBeDefined();
    s.db
      .update(externalEffect)
      .set({ state: 'sending', claimFence: 1, receipt: null })
      .where(eq(externalEffect.id, row?.id as string))
      .run();
    await expect(
      executeConnectorToolCall(deps, ctx, 'connector_cairn-mail__send', args),
    ).rejects.toThrow(/unknown|not retried|interrupted/i);
    expect(calls).toHaveLength(1);
    s.dispose();
  });
});
