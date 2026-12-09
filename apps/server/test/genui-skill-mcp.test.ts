import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/oar-coordinator-mcp.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/services/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import {
  BUILTIN_MCP_SKILLS,
  type BuiltinSkillDocument,
  listBuiltinSkills,
  readBuiltinSkillDoc,
} from '../src/services/skills/genui/index.js';
import { bootServer, type TestServer } from './helpers.js';

let server: TestServer | null = null;

afterEach(() => {
  server?.dispose();
  server = null;
});

function setupReadSkillTool() {
  const s = bootServer();
  server = s;
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: new OarStreamStore({ db: s.db, streamsDir: s.dataDir }),
    machineHub: s.machineHub,
    user: s.user,
    dataDir: s.dataDir,
    teamId: s.team.id,
    sessionId: 'sess-genui-test',
    attachmentsDir: s.dataDir,
  });
  const readSkill = tools.find((t) => t.name === 'read_skill');
  if (!readSkill) {
    throw new Error('read_skill tool not found in buildCoordinatorMcpTools');
  }
  return readSkill;
}

describe('genui bundled skill and read_skill MCP tool', () => {
  test('registers read_skill in COORDINATOR_CORE_TOOL_NAMES and buildCoordinatorMcpTools with readOnlyHint', () => {
    expect(COORDINATOR_CORE_TOOL_NAMES).toContain('read_skill');
    const readSkill = setupReadSkillTool();
    expect(readSkill.annotations?.readOnlyHint).toBe(true);
    expect(readSkill.inputSchema).toMatchObject({
      type: 'object',
      required: ['skill'],
    });
  });

  test('read_skill({ skill: "genui" }) returns SKILL.md with cairn.sendPrompt, zero lody leaks, and all 4 references', async () => {
    const readSkill = setupReadSkillTool();
    const doc = (await readSkill.invoke({ skill: 'genui' })) as BuiltinSkillDocument;

    expect(doc.skill).toBe('genui');
    expect(doc.path).toBe('SKILL.md');
    expect(doc.content).toContain('cairn.sendPrompt');
    expect(doc.content).toContain('<Tabs>');
    expect(doc.content).toContain('Suggested Replies');
    expect(doc.content).not.toContain('lody.sendPrompt');
    expect(doc.content).not.toContain('lody.*');
    expect(doc.content).not.toContain('skill://genui/');
    expect(doc.availablePaths).toEqual([
      'references/controls.md',
      'references/expressions.md',
      'references/layout-text.md',
      'references/svg.md',
    ]);
    expect(doc.bytes).toBe(Buffer.byteLength(doc.content, 'utf8'));
    expect(doc.sha256).toBe(createHash('sha256').update(doc.content, 'utf8').digest('hex'));
  });

  test('read_skill({ skill: "genui", path: "references/svg.md" }) and all reference docs load cleanly with zero lody leaks', async () => {
    const readSkill = setupReadSkillTool();
    const svgDoc = (await readSkill.invoke({
      skill: 'genui',
      path: 'references/svg.md',
    })) as BuiltinSkillDocument;

    expect(svgDoc.skill).toBe('genui');
    expect(svgDoc.path).toBe('references/svg.md');
    expect(svgDoc.availablePaths).toBeUndefined();
    expect(svgDoc.content).toContain('<Mock');
    expect(svgDoc.content).toContain('cairn.sendPrompt');

    const genuiSkill = BUILTIN_MCP_SKILLS.genui;
    if (!genuiSkill) {
      throw new Error('genui skill missing from BUILTIN_MCP_SKILLS');
    }
    for (const refPath of genuiSkill.referencePaths) {
      const refDoc = readBuiltinSkillDoc('genui', refPath);
      expect(refDoc.path).toBe(refPath);
      expect(refDoc.content).not.toContain('lody.sendPrompt');
      expect(refDoc.content).not.toContain('lody.*');
      expect(refDoc.content).not.toContain('@lody/');
      expect(refDoc.content).not.toContain('skill://genui/');
    }

    expect(listBuiltinSkills()).toEqual([
      {
        name: 'genui',
        description: expect.any(String),
        entryPath: 'SKILL.md',
        referencePaths: [
          'references/controls.md',
          'references/expressions.md',
          'references/layout-text.md',
          'references/svg.md',
        ],
      },
    ]);
  });

  test('rejects unknown skill, unknown path, and traversal paths cleanly', async () => {
    const readSkill = setupReadSkillTool();

    expect(() => readSkill.invoke({ skill: 'unknown-skill' })).toThrowError(HttpError);
    try {
      await readSkill.invoke({ skill: 'unknown-skill' });
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(404);
    }

    for (const badPath of ['../etc/passwd', '/etc/passwd', 'references\\svg.md']) {
      try {
        await readSkill.invoke({ skill: 'genui', path: badPath });
        throw new Error(`Expected failure for path: ${badPath}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(400);
      }
    }

    try {
      await readSkill.invoke({ skill: 'genui', path: 'references/nonexistent.md' });
      throw new Error('Expected 404 for nonexistent reference path');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(404);
    }
  });

  test('COORDINATOR_PROTOCOL_PROMPT stays compact and includes the read_skill({ skill: "genui" }) entry line', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('read_skill({ skill: "genui" })');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('cairn.sendPrompt');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('# GenUI Surface Authoring');
    expect(COORDINATOR_PROTOCOL_PROMPT.length).toBeLessThan(800);
  });
});
