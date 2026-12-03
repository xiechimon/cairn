import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

export type SkillSourceKind = 'localPath' | 'github';

export interface SkillSourceRecord {
  skillId: string;
  kind: SkillSourceKind;
  ref: string;
  importedAt: number;
  refreshedAt: number | null;
  teamId?: string;
  commit?: string;
  sourceHash?: string;
  installedHash?: string;
  latest?: SkillSourceLatest;
}

export interface SkillSourceLatest {
  hash: string;
  commit?: string;
  checkedAt: number;
}

export interface SkillContentEntry {
  path: string;
  blobSha: string;
}

export function gitBlobSha(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

const OS_METADATA_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export function skillContentHash(entries: SkillContentEntry[]): string {
  const hash = createHash('sha256');
  const counted = entries.filter((entry) => !OS_METADATA_FILES.has(basename(entry.path)));
  for (const entry of counted.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${entry.path}\0${entry.blobSha}\n`);
  }
  return hash.digest('hex');
}

interface SkillSourcesFile {
  version: 1;
  sources: Record<string, SkillSourceRecord>;
}

function emptyFile(): SkillSourcesFile {
  return { version: 1, sources: {} };
}

function readFile(path: string): SkillSourcesFile {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return emptyFile();
  }
  try {
    const parsed = JSON.parse(raw) as SkillSourcesFile;
    if (parsed.version !== 1 || typeof parsed.sources !== 'object' || parsed.sources === null) {
      return emptyFile();
    }
    return { version: 1, sources: { ...parsed.sources } };
  } catch {
    return emptyFile();
  }
}

let writeChain: Promise<void> = Promise.resolve();

function writeFileAtomic(path: string, file: SkillSourcesFile): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
  renameSync(tmp, path);
}

export function readSkillSource(path: string, skillId: string): SkillSourceRecord | null {
  return readFile(path).sources[skillId] ?? null;
}

export function writeSkillSource(path: string, record: SkillSourceRecord): Promise<void> {
  const task = writeChain.then(() => {
    const file = readFile(path);
    writeFileAtomic(path, {
      version: 1,
      sources: { ...file.sources, [record.skillId]: record },
    });
  });
  writeChain = task.catch(() => {});
  return task;
}

export function removeSkillSource(path: string, skillId: string): Promise<void> {
  const task = writeChain.then(() => {
    const file = readFile(path);
    if (file.sources[skillId] === undefined) return;
    const sources = { ...file.sources };
    delete sources[skillId];
    writeFileAtomic(path, { version: 1, sources });
  });
  writeChain = task.catch(() => {});
  return task;
}
