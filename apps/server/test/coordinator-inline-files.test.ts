import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComputerCall, MachineStreamEvent } from '@cairn/shared';
import { CORE_COORDINATOR_TOOLS, OWN_COMPUTER_NO_MAC } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  coordinatorInput as coordinatorInputTable,
  machine as machineTable,
} from '../src/db/schema.js';
import { writeAttachmentFile } from '../src/services/attachments.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { coordinatorTurnRow } from '../src/services/coordinator-inputs.js';
import {
  COORDINATOR_COMPUTER_TOOL_OFFERS,
  coordinatorToolDefs,
} from '../src/services/coordinator-tool-defs.js';
import { receiveComputerFrames, stageTurnAttachments } from '../src/services/machine-computer.js';
import { isCoordinatorComputerTool } from '../src/services/machine-relay.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

let server: TestServer | null = null;
afterEach(() => {
  server?.dispose();
  server = null;
});

function setup(opts: { online?: boolean; owner?: boolean } = {}) {
  const s = bootServer({ githubFetch: async () => new Response('[]') });
  server = s;
  const userId = opts.owner === false ? 'other-user' : s.svc.user.id;
  const macId = insertMachine(s, {
    name: 'owners-mac',
    capabilities: { mcpServers: [], skills: [], ownComputer: true, ownComputerShell: true },
  });
  const plainToken = 'mac-bearer-secret';
  s.db
    .update(machineTable)
    .set({
      kind: 'local',
      tokenHash: createHash('sha256').update(plainToken).digest('hex'),
    })
    .where(eq(machineTable.id, macId))
    .run();
  const calls: ComputerCall[] = [];
  if (opts.online !== false) {
    s.machineHub.subscribeMachine(s.team.id, macId, (ev: MachineStreamEvent) => {
      if (ev.type === 'computer') calls.push(ev.call);
    });
  }
  s.db.insert(chiefTable).values({ id: 'c1', userId, teamId: s.team.id, createdAt: 1 }).run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: 'chief-t1',
      chiefId: 'c1',
      userId,
      teamId: s.team.id,
      title: 'inline files',
      createdAt: 2,
      updatedAt: 2,
      sessionId: '',
      sessionOpenedAt: 2,
    })
    .run();
  s.db
    .insert(coordinatorInputTable)
    .values({
      id: 's1',
      threadId: 'chief-t1',
      stepId: 's1',
      kind: 'initial',
      state: 'consumed',
      entryId: '0',
      ownerMessageIds: ['m1'],
      content: 'export resume.pdf to png',
      createdAt: 3,
    })
    .run();
  const deps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
  const input = s.db
    .select()
    .from(coordinatorInputTable)
    .where(eq(coordinatorInputTable.id, 's1'))
    .get()!;
  const threadRow = s.db
    .select()
    .from(chiefThreadTable)
    .where(eq(chiefThreadTable.id, 'chief-t1'))
    .get()!;
  const stepRow = coordinatorTurnRow(input, threadRow, { status: 'claimed', claimedAt: 3 });
  return { s, deps, macId, calls, plainToken, stepRow, threadRow };
}

function seedPdfAttachment(s: TestServer, id = 'att-pdf-1', fileName = 'resume.pdf') {
  const key = `${s.team.id}/${id}.pdf`;
  writeAttachmentFile(s.attachmentsDir, key, PDF_BYTES);
  s.db
    .insert(attachmentTable)
    .values({
      id,
      teamId: s.team.id,
      createdBy: s.svc.user.id,
      fileName,
      mimeType: 'application/pdf',
      sizeBytes: PDF_BYTES.length,
      storageKey: key,
      grantId: 'g1',
      scope: 'message',
      status: 'ready',
      createdAt: 1,
    })
    .run();
  return key;
}

describe('Coordinator attach_file and upload staging contract', () => {
  test('attach_file is offered whenever a tool can return an image or file and routed as a computer tool', () => {
    expect(COORDINATOR_COMPUTER_TOOL_OFFERS.attach_file).toEqual({
      offered: 'when_a_tool_can_return_an_image_or_file',
    });
    for (const only of [{ agentBrowser: true }, { workspaceTools: true }, { desktopTools: true }])
      expect(coordinatorToolDefs(only).map((d) => d.name)).toContain('attach_file');
    expect('withheld' in COORDINATOR_COMPUTER_TOOL_OFFERS.stage_attachment).toBe(true);
    expect(coordinatorToolDefs({ ownComputer: true }).map((d) => d.name)).toContain('attach_file');
    expect(coordinatorToolDefs({ ownComputer: false }).map((d) => d.name)).not.toContain(
      'attach_file',
    );
    expect(isCoordinatorComputerTool('attach_file')).toBe(true);
    expect(isCoordinatorComputerTool('stage_attachment')).toBe(false);
  });

  test('stageTurnAttachments stages uploaded files onto the Mac and injects their paths', async () => {
    const { s, deps, macId, calls, stepRow, threadRow } = setup();
    const key = seedPdfAttachment(s);
    const prompt = `Export this PDF:\n[resume.pdf](attachment:${key})`;

    const pending = stageTurnAttachments(deps, stepRow, threadRow, prompt);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.tool).toBe('stage_attachment');
    expect(call.params).toEqual({
      threadId: 'chief-t1',
      attachmentId: 'att-pdf-1',
      fileName: 'resume.pdf',
    });

    receiveComputerFrames(s.db, s.svc.hub, macId, call.callId, [
      {
        kind: 'done',
        seq: 1,
        text: JSON.stringify({
          path: '/var/folders/cairn-uploads/chief-t1/att-pdf-1-resume.pdf',
          sizeBytes: PDF_BYTES.length,
        }),
      },
    ]);

    const note = await pending;
    expect(note).toContain('<staged_uploads>');
    expect(note).toContain('/var/folders/cairn-uploads/chief-t1/att-pdf-1-resume.pdf');
    expect(note).toContain('resume.pdf (application/pdf');
  });

  test('stageTurnAttachments reports a plain failure line when the Mac is offline and skips non-owner threads', async () => {
    const offline = setup({ online: false });
    const offlineKey = seedPdfAttachment(offline.s);
    const offlineNote = await stageTurnAttachments(
      offline.deps,
      offline.stepRow,
      offline.threadRow,
      `[resume.pdf](attachment:${offlineKey})`,
    );
    expect(offlineNote).toContain('could not be staged');
    expect(offlineNote).toContain(OWN_COMPUTER_NO_MAC);
    offline.s.dispose();
    server = null;

    const nonOwner = setup({ online: true, owner: false });
    const nonOwnerKey = seedPdfAttachment(nonOwner.s);
    const nonOwnerNote = await stageTurnAttachments(
      nonOwner.deps,
      nonOwner.stepRow,
      nonOwner.threadRow,
      `[resume.pdf](attachment:${nonOwnerKey})`,
    );
    expect(nonOwnerNote).toBeNull();
    expect(nonOwner.calls).toEqual([]);
  });

  test('stageTurnAttachments skips untrusted mail turns', async () => {
    const { s, deps, calls, stepRow, threadRow } = setup();
    const key = seedPdfAttachment(s);

    const mailNote = await stageTurnAttachments(
      deps,
      stepRow,
      threadRow,
      `[wake:wake] provenance=mail:m1\n![resume.pdf](attachment:${key})`,
    );
    expect(mailNote).toBeNull();
    expect(calls).toEqual([]);
  });

  test('skills tool is core-loaded and lets the Coordinator read SKILL.md and reference files safely', async () => {
    const { s, deps } = setup();
    const ctx = {
      teamId: s.team.id,
      userId: s.svc.user.id,
      chiefId: 'c1',
      threadId: 'chief-t1',
      chiefAgentId: null,
      conversationId: 'chief-t1',
    };
    const skillDir = join(s.skillsDir, 'great-resume');
    mkdirSync(join(skillDir, 'references'), { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: great-resume\ndescription: Resume rewrite guide\n---\n\n# Great Resume\nFollow the ledger.\n',
    );
    writeFileSync(
      join(skillDir, 'references', 'claim-evidence-ledger.md'),
      '# Claim Evidence Ledger\nKeep facts real.\n',
    );
    writeFileSync(join(s.skillsDir, 'outside.txt'), 'secret-outside');

    expect(CORE_COORDINATOR_TOOLS.has('skills')).toBe(true);

    const listed = JSON.parse(await executeChiefTool(deps, ctx, 'skills', {})) as {
      id: string;
      name: string;
      description: string | null;
    }[];
    expect(listed).toEqual([
      { id: 'great-resume', name: 'great-resume', description: 'Resume rewrite guide' },
    ]);

    const doc = JSON.parse(
      await executeChiefTool(deps, ctx, 'skills', { skillId: 'great-resume' }),
    ) as {
      id: string;
      name: string;
      description: string | null;
      path: string;
      content: string;
      files: string[];
    };
    expect(doc.id).toBe('great-resume');
    expect(doc.path).toBe('SKILL.md');
    expect(doc.content).toContain('# Great Resume');
    expect([...doc.files].sort()).toEqual(['SKILL.md', 'references/claim-evidence-ledger.md']);

    const ref = JSON.parse(
      await executeChiefTool(deps, ctx, 'skills', {
        skillId: 'great-resume',
        path: 'references/claim-evidence-ledger.md',
      }),
    ) as { path: string; content: string };
    expect(ref.path).toBe('references/claim-evidence-ledger.md');
    expect(ref.content).toContain('# Claim Evidence Ledger');

    await expect(
      executeChiefTool(deps, ctx, 'skills', {
        skillId: 'great-resume',
        path: '../outside.txt',
      }),
    ).rejects.toMatchObject({ name: 'NotFoundError' });

    await expect(
      executeChiefTool(deps, ctx, 'skills', { skillId: 'no-such-skill' }),
    ).rejects.toMatchObject({ name: 'NotFoundError' });
  });
});
