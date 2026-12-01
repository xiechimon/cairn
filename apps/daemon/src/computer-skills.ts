import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import {
  MAX_COMPUTER_SKILLS,
  MAX_SKILL_FILE_BYTES,
  SKILL_DIR_NAME_RE,
  SKILL_ENTRY_FILE,
} from '@cairn/shared';
import {
  type ComputerSkillFile,
  checkComputerSkillFiles,
  computerSkillContentHash,
} from '@cairn/shared/computer-skill-files';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';

const IGNORED_ENTRIES = new Set(['.git', '.DS_Store', 'node_modules', '__pycache__']);

export interface ScannedComputerSkill {
  name: string;
  contentHash: string;
  modifiedAtMs: number;
  files: ComputerSkillFile[];
  dir: string;
}

export interface ComputerSkillScan {
  complete: boolean;
  skills: ScannedComputerSkill[];
}

export function computerSkillRoots(): string[] {
  return [join(homedir(), '.agents', 'skills'), join(homedir(), '.claude', 'skills')];
}

function inside(real: string, bounds: readonly string[]): boolean {
  return bounds.some((bound) => real === bound || real.startsWith(bound + sep));
}

interface Walked {
  files: (ComputerSkillFile & { real: string })[];
  modifiedAtMs: number;
}

function walkSkill(dir: string, bounds: readonly string[], limit: number): Walked | null {
  const files: Walked['files'] = [];
  let modifiedAtMs = 0;
  const visit = (current: string, prefix: string): boolean => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (IGNORED_ENTRIES.has(entry.name)) continue;
      const full = join(current, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const link = lstatSync(full);
      if (link.isDirectory()) {
        if (!visit(full, rel)) return false;
        continue;
      }
      let real = full;
      if (link.isSymbolicLink()) {
        try {
          real = realpathSync(full);
        } catch {
          continue;
        }
        if (!inside(real, bounds)) return false;
      }
      const st = statSync(real);
      if (st.isDirectory()) continue;
      if (!st.isFile() || st.size > MAX_SKILL_FILE_BYTES) continue;
      if (files.length >= limit) return false;
      const bytes = readFileSync(real);
      if (bytes.includes(0)) continue;
      files.push({
        path: rel,
        sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        real,
      });
      modifiedAtMs = Math.max(modifiedAtMs, Math.floor(st.mtimeMs));
    }
    return true;
  };
  return visit(dir, '') ? { files, modifiedAtMs } : null;
}

export function scanComputerSkills(
  roots: readonly string[] = computerSkillRoots(),
): ComputerSkillScan {
  const bounds: string[] = [];
  for (const root of roots) {
    try {
      bounds.push(realpathSync(root));
    } catch {}
  }
  const skills: ScannedComputerSkill[] = [];
  const seenNames = new Set<string>();
  const seenReal = new Set<string>();
  let complete = true;
  for (const root of roots) {
    let entries: string[];
    try {
      entries = readdirSync(root).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') complete = false;
      continue;
    }
    for (const entry of entries) {
      if (skills.length >= MAX_COMPUTER_SKILLS) return { complete, skills };
      const dir = join(root, entry);
      let real: string;
      try {
        real = realpathSync(dir);
        if (!statSync(real).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!inside(real, bounds) || seenReal.has(real)) continue;
      seenReal.add(real);
      let walked: Walked | null;
      try {
        walked = walkSkill(real, bounds, 257);
      } catch {
        complete = false;
        continue;
      }
      if (walked === null) continue;
      const files = walked.files.map(({ real: _real, ...file }) => file);
      if (checkComputerSkillFiles(files) !== null) continue;
      const entryFile = walked.files.find((file) => file.path === SKILL_ENTRY_FILE);
      if (entryFile === undefined) continue;
      const front = parseSkillFrontmatter(readFileSync(entryFile.real, 'utf8'));
      if (
        front.name === undefined ||
        front.description === undefined ||
        !SKILL_DIR_NAME_RE.test(front.name) ||
        seenNames.has(front.name)
      ) {
        continue;
      }
      seenNames.add(front.name);
      skills.push({
        name: front.name,
        contentHash: computerSkillContentHash(files),
        modifiedAtMs: walked.modifiedAtMs,
        files,
        dir: real,
      });
    }
  }
  return { complete, skills };
}

export function readSkillUploadFiles(
  skill: ScannedComputerSkill,
): { path: string; contentBase64: string }[] | null {
  const out: { path: string; contentBase64: string }[] = [];
  for (const file of skill.files) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(skill.dir, ...file.path.split('/')));
    } catch {
      return null;
    }
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) return null;
    out.push({ path: file.path, contentBase64: bytes.toString('base64') });
  }
  return out;
}
