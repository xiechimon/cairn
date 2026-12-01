import { createHash } from 'node:crypto';
import {
  MAX_COMPUTER_SKILL_FILES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SKILL_ENTRY_FILE,
} from '../records/skill.js';

export interface ComputerSkillFile {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export function computerSkillContentHash(files: readonly ComputerSkillFile[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.sha256}\n`);
  }
  return hash.digest('hex');
}

function unsafePath(path: string): boolean {
  return (
    path === '' ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  );
}

export function checkComputerSkillFiles(files: readonly ComputerSkillFile[]): string | null {
  if (files.length > MAX_COMPUTER_SKILL_FILES) {
    return `too many files (${files.length}, limit ${MAX_COMPUTER_SKILL_FILES})`;
  }
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (unsafePath(file.path)) return `unsafe file path ${JSON.stringify(file.path)}`;
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) return `duplicate file path ${JSON.stringify(file.path)}`;
    seen.add(folded);
    if (file.sizeBytes > MAX_SKILL_FILE_BYTES) {
      return `${file.path} is ${file.sizeBytes} bytes (limit ${MAX_SKILL_FILE_BYTES})`;
    }
    total += file.sizeBytes;
  }
  if (total > MAX_SKILL_TOTAL_BYTES) {
    return `total ${total} bytes (limit ${MAX_SKILL_TOTAL_BYTES})`;
  }
  if (!files.some((file) => file.path === SKILL_ENTRY_FILE)) {
    return `no ${SKILL_ENTRY_FILE} at the top of the folder`;
  }
  return null;
}
