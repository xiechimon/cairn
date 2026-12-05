import { join } from 'node:path';
import type { HcClient } from './hc-client.js';

export const MAINTAINED_HC_HARNESSES = ['claude', 'devin', 'pi', 'agy'] as const;
export type MaintainedHcHarness = (typeof MAINTAINED_HC_HARNESSES)[number];

const PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function validateProfileId(profileId: string): string {
  if (!PROFILE_ID_RE.test(profileId) || profileId.includes('..')) {
    throw new Error(`invalid cairn profile id: ${profileId}`);
  }
  return profileId;
}

export function profileDirPath(profileId: string, homeDir?: string): string {
  return `${homeDir ?? '~'}/.cairn/profiles/${validateProfileId(profileId)}`;
}

export function profileEnvForHarness(
  kind: MaintainedHcHarness,
  profileId: string,
  homeDir?: string,
): Record<string, string> {
  const dir = profileDirPath(profileId, homeDir);
  switch (kind) {
    case 'claude':
      return { CLAUDE_CONFIG_DIR: dir };
    case 'pi':
      return { PI_CODING_AGENT_DIR: dir };
    case 'agy':
      return { ANTIGRAVITY_DATA_DIR: dir };
    case 'devin':
      return { DEVIN_CONFIG_DIR: dir };
    default: {
      const unknownKind = (kind as { kind?: unknown }).kind ?? kind;
      throw new Error(`unsupported harness kind: ${String(unknownKind)}`);
    }
  }
}

export interface HcMcpServerEntry {
  type?: 'http' | 'stdio' | undefined;
  url?: string | undefined;
  headers?: Record<string, string> | undefined;
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface HcSkillBundleItem {
  id: string;
  name: string;
  description?: string | null | undefined;
  content: string;
}

export interface HcHarnessBundleInput {
  kind: MaintainedHcHarness;
  cwd: string;
  taskTitle?: string | undefined;
  brief?: string | undefined;
  mcpServers?: Record<string, HcMcpServerEntry> | undefined;
  skills?: readonly HcSkillBundleItem[] | undefined;
}

export interface HcHarnessBundle {
  files: Array<{ path: string; content: string }>;
  mcpConfigPath?: string | undefined;
  briefPath?: string | undefined;
  extraDirs?: string[] | undefined;
}

function validateSkillId(id: string): string {
  if (!PROFILE_ID_RE.test(id) || id.includes('..') || id.includes('/')) {
    throw new Error(`invalid skill id: ${id}`);
  }
  return id;
}

export function compileHcHarnessBundle(input: HcHarnessBundleInput): HcHarnessBundle {
  const files: Array<{ path: string; content: string }> = [];
  const skills = input.skills ?? [];
  const mcpServers = input.mcpServers ?? {};

  for (const skill of skills) {
    const id = validateSkillId(skill.id);
    const rel = `.cairn/skills/${id}/SKILL.md`;
    files.push({ path: rel, content: skill.content });
    if (input.kind === 'claude') {
      files.push({ path: `.claude/skills/${id}/SKILL.md`, content: skill.content });
    }
  }

  let mcpConfigPath: string | undefined;
  if (Object.keys(mcpServers).length > 0) {
    const rel = '.cairn/mcp.json';
    files.push({ path: rel, content: `${JSON.stringify({ mcpServers }, null, 2)}\n` });
    mcpConfigPath = join(input.cwd, rel);
  }

  let briefPath: string | undefined;
  const brief = input.brief ?? '';
  if (brief.trim() !== '' || skills.length > 0) {
    const rel = '.cairn/brief.md';
    const sections: string[] = [];
    if (input.taskTitle !== undefined && input.taskTitle.trim() !== '') {
      sections.push(`# ${input.taskTitle.trim()}`);
    }
    if (brief.trim() !== '') sections.push(brief.trim());
    if (skills.length > 0) {
      const lines = skills.map(
        (skill) =>
          `- ${skill.name} (\`${skill.id}\`): \`.cairn/skills/${skill.id}/SKILL.md\`${
            skill.description ? ` — ${skill.description}` : ''
          }`,
      );
      sections.push(`## Synced Cairn skills\n\n${lines.join('\n')}`);
    }
    files.push({ path: rel, content: `${sections.join('\n\n')}\n` });
    briefPath = join(input.cwd, rel);
  }

  const extraDirs = skills.length > 0 ? [join(input.cwd, '.cairn/skills')] : undefined;
  return {
    files,
    ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
    ...(briefPath !== undefined ? { briefPath } : {}),
    ...(extraDirs !== undefined ? { extraDirs } : {}),
  };
}

export async function syncHcHarnessBundle(
  client: Pick<HcClient, 'writeFile'>,
  input: HcHarnessBundleInput & { machine?: string | undefined },
): Promise<HcHarnessBundle> {
  const bundle = compileHcHarnessBundle(input);
  for (const file of bundle.files) {
    await client.writeFile({
      path: file.path,
      content: file.content,
      cwd: input.cwd,
      on: input.machine,
    });
  }
  return bundle;
}

export function buildProfileLoginCommand(
  kind: MaintainedHcHarness,
  profileId: string,
  homeDir?: string,
): { argv: string[]; env: Record<string, string> } {
  const env = profileEnvForHarness(kind, profileId, homeDir);
  switch (kind) {
    case 'claude':
      return { argv: ['claude', 'auth', 'login'], env };
    case 'devin':
      return { argv: ['devin', 'login'], env };
    case 'pi':
      return { argv: ['pi'], env };
    case 'agy':
      return { argv: ['agy', 'acp', '--login'], env };
    default: {
      const unknownKind = (kind as { kind?: unknown }).kind ?? kind;
      throw new Error(`unsupported harness kind: ${String(unknownKind)}`);
    }
  }
}
