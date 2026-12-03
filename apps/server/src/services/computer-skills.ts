import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  MAX_SKILL_FILE_BYTES,
  type MachineComputerSkillsReportBody,
  type MachineComputerSkillsReportResponse,
  type MachineComputerSkillUploadBody,
  SKILL_DIR_NAME_RE,
  SKILL_ENTRY_FILE,
  type SkillFileBody,
  type SkillRecord,
} from '@cairn/shared';
import {
  checkComputerSkillFiles,
  computerSkillContentHash,
} from '@cairn/shared/computer-skill-files';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { and, eq, isNull, notInArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { computerSkill, machine } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { NotFoundError } from './builds.js';
import {
  createLocalSkill,
  type LocalSkill,
  listSkillFiles,
  readSkillFile,
  type SkillAuditActor,
  scanLocalSkills,
} from './skills.js';

export interface SkillsSource {
  db: Db;
  skillsDir: string;
  dataDir?: string | undefined;
}

export interface TeamSkill extends LocalSkill {
  computerName?: string;
}

const STORE_DIR = 'computer-skills';

function storeRoot(dataDir: string): string {
  return join(dataDir, STORE_DIR);
}

function blobDir(dataDir: string, contentHash: string): string {
  return join(storeRoot(dataDir), contentHash);
}

function refuse(message: string): never {
  throw new HttpError(400, message);
}

function validateSummary(skill: MachineComputerSkillsReportBody['skills'][number]): void {
  if (!SKILL_DIR_NAME_RE.test(skill.name))
    refuse(`skill name ${JSON.stringify(skill.name)} is not allowed`);
  const problem = checkComputerSkillFiles(skill.files);
  if (problem !== null) refuse(`skill ${skill.name}: ${problem}`);
  if (computerSkillContentHash(skill.files) !== skill.contentHash) {
    refuse(`skill ${skill.name}: content hash does not match its files`);
  }
}

function blobComplete(dataDir: string, contentHash: string): boolean {
  return existsSync(join(blobDir(dataDir, contentHash), SKILL_ENTRY_FILE));
}

function describeBlob(dataDir: string, contentHash: string): string | null {
  try {
    const text = readFileSync(join(blobDir(dataDir, contentHash), SKILL_ENTRY_FILE), 'utf8');
    return parseSkillFrontmatter(text).description ?? null;
  } catch {
    return null;
  }
}

function dataDirOf(deps: SkillsSource): string {
  if (deps.dataDir === undefined) throw new HttpError(500, 'the server has no data directory');
  return deps.dataDir;
}

function upsertRow(
  db: Db,
  machineId: string,
  skill: MachineComputerSkillsReportBody['skills'][number],
  description: string,
): void {
  const receivedAt = nowMs();
  const existing = db
    .select({ contentHash: computerSkill.contentHash, modifiedAtMs: computerSkill.modifiedAtMs })
    .from(computerSkill)
    .where(and(eq(computerSkill.machineId, machineId), eq(computerSkill.name, skill.name)))
    .get();
  const values = {
    machineId,
    name: skill.name,
    description,
    contentHash: skill.contentHash,
    modifiedAtMs:
      existing?.contentHash === skill.contentHash
        ? existing.modifiedAtMs
        : Math.min(skill.modifiedAtMs, receivedAt),
    reportedAt: receivedAt,
  };
  db.insert(computerSkill)
    .values(values)
    .onConflictDoUpdate({ target: [computerSkill.machineId, computerSkill.name], set: values })
    .run();
}

function dropUnreferencedBlobs(deps: SkillsSource, dataDir: string): void {
  const referenced = new Set(
    deps.db
      .select({ hash: computerSkill.contentHash })
      .from(computerSkill)
      .all()
      .map((row) => row.hash),
  );
  let entries: string[];
  try {
    entries = readdirSync(storeRoot(dataDir));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!referenced.has(entry)) {
      rmSync(join(storeRoot(dataDir), entry), { recursive: true, force: true });
    }
  }
}

export function reportComputerSkills(
  deps: SkillsSource,
  machineId: string,
  body: MachineComputerSkillsReportBody,
): MachineComputerSkillsReportResponse {
  const dataDir = dataDirOf(deps);
  const names = new Set<string>();
  for (const skill of body.skills) {
    validateSummary(skill);
    if (names.has(skill.name)) refuse(`skill ${skill.name} is reported twice`);
    names.add(skill.name);
  }
  const upload: string[] = [];
  deps.db.transaction((tx) => {
    for (const skill of body.skills) {
      const description = blobComplete(dataDir, skill.contentHash)
        ? describeBlob(dataDir, skill.contentHash)
        : null;
      if (description === null) upload.push(skill.name);
      else upsertRow(tx as unknown as Db, machineId, skill, description);
    }
    const mine = eq(computerSkill.machineId, machineId);
    tx.delete(computerSkill)
      .where(names.size === 0 ? mine : and(mine, notInArray(computerSkill.name, [...names])))
      .run();
  });
  dropUnreferencedBlobs(deps, dataDir);
  return { upload };
}

export function receiveComputerSkillUpload(
  deps: SkillsSource,
  machineId: string,
  body: MachineComputerSkillUploadBody,
): void {
  const dataDir = dataDirOf(deps);
  const { skill } = body;
  validateSummary(skill);
  const promised = new Map(skill.files.map((file) => [file.path, file]));
  if (body.files.length !== promised.size)
    refuse(`skill ${skill.name}: file list differs from the report`);
  const decoded = new Map<string, Buffer>();
  for (const file of body.files) {
    const expected = promised.get(file.path);
    if (expected === undefined || decoded.has(file.path)) {
      refuse(`skill ${skill.name}: unexpected file ${JSON.stringify(file.path)}`);
    }
    const bytes = Buffer.from(file.contentBase64, 'base64');
    if (bytes.length !== expected.sizeBytes || bytes.length > MAX_SKILL_FILE_BYTES) {
      refuse(`skill ${skill.name}: ${file.path} does not have the reported size`);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== expected.sha256) {
      refuse(`skill ${skill.name}: ${file.path} does not match its reported hash`);
    }
    if (bytes.includes(0)) refuse(`skill ${skill.name}: ${file.path} is not text`);
    decoded.set(file.path, bytes);
  }
  const entry = decoded.get(SKILL_ENTRY_FILE);
  const front = entry === undefined ? {} : parseSkillFrontmatter(entry.toString('utf8'));
  if (front.name !== skill.name)
    refuse(`skill ${skill.name}: ${SKILL_ENTRY_FILE} names a different skill`);
  if (front.description === undefined)
    refuse(`skill ${skill.name}: ${SKILL_ENTRY_FILE} has no description`);

  if (!blobComplete(dataDir, skill.contentHash)) {
    const root = storeRoot(dataDir);
    mkdirSync(root, { recursive: true });
    const staging = join(root, `.incoming-${randomBytes(8).toString('hex')}`);
    try {
      for (const [path, bytes] of decoded) {
        const target = join(staging, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes, { flag: 'wx' });
      }
      try {
        renameSync(staging, blobDir(dataDir, skill.contentHash));
      } catch (err) {
        if (!blobComplete(dataDir, skill.contentHash)) throw err;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  upsertRow(deps.db, machineId, skill, front.description);
}

export function scanTeamSkills(deps: SkillsSource, opts: { strict?: boolean } = {}): TeamSkill[] {
  const managed: TeamSkill[] = scanLocalSkills(deps.skillsDir, opts);
  const taken = new Set(managed.flatMap((skill) => [skill.id, skill.dirName]));
  const rows = deps.db
    .select({
      name: computerSkill.name,
      description: computerSkill.description,
      contentHash: computerSkill.contentHash,
      modifiedAtMs: computerSkill.modifiedAtMs,
      reportedAt: computerSkill.reportedAt,
      machineId: computerSkill.machineId,
      machineName: machine.name,
    })
    .from(computerSkill)
    .innerJoin(machine, eq(machine.id, computerSkill.machineId))
    .where(isNull(machine.retiredAt))
    .all();
  if (rows.length === 0) return managed;
  const dataDir = dataDirOf(deps);
  const winners = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (taken.has(row.name) || !blobComplete(dataDir, row.contentHash)) continue;
    const best = winners.get(row.name);
    if (
      best === undefined ||
      row.modifiedAtMs > best.modifiedAtMs ||
      (row.modifiedAtMs === best.modifiedAtMs &&
        (row.reportedAt > best.reportedAt ||
          (row.reportedAt === best.reportedAt && row.machineId > best.machineId)))
    ) {
      winners.set(row.name, row);
    }
  }
  const fromComputers: TeamSkill[] = [...winners.values()].map((row) => ({
    id: row.name,
    name: row.name,
    description: row.description,
    dirName: row.name,
    dir: blobDir(dataDir, row.contentHash),
    computerName: row.machineName,
  }));
  return [...managed, ...fromComputers].sort((a, b) => a.id.localeCompare(b.id));
}

export function resolveTeamSkill(
  deps: SkillsSource,
  id: string,
): { skill: TeamSkill; dir: string } | null {
  if (id === '' || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) return null;
  const skill = scanTeamSkills(deps).find((s) => s.id === id);
  return skill === undefined ? null : { skill, dir: skill.dir };
}

export function isComputerSkill(skill: TeamSkill): boolean {
  return skill.computerName !== undefined;
}

export interface SkillDocument {
  id: string;
  name: string;
  description: string | null;
  path: string;
  content: string;
  files: string[];
}

export function readSkillDocument(
  source: SkillsSource,
  skillId: string,
  filePath?: string,
): SkillDocument {
  const found = resolveTeamSkill(source, skillId);
  if (found === null) throw new NotFoundError(`skill ${skillId}`);
  const target =
    filePath !== undefined && filePath.trim() !== '' ? filePath.trim() : SKILL_ENTRY_FILE;
  const content = readSkillFile(found.dir, target);
  if (content === null) throw new NotFoundError(`skill file ${skillId}/${target}`);
  return {
    id: found.skill.id,
    name: found.skill.name,
    description: found.skill.description,
    path: target,
    content,
    files: listSkillFiles(found.dir),
  };
}

export function filterKnownSkillIds(source: SkillsSource, ids: string[]): string[] {
  const known = new Set(scanTeamSkills(source).map((s) => s.id));
  return ids.filter((id) => known.has(id));
}

export function refuseComputerSkill(deps: SkillsSource, id: string): void {
  const found = resolveTeamSkill(deps, id);
  if (found !== null && isComputerSkill(found.skill)) {
    throw new HttpError(
      409,
      `skill ${id} comes from a skills folder on ${found.skill.computerName}; change or remove it there`,
    );
  }
}

export function copyComputerSkillToManaged(
  deps: SkillsSource & { teamId: string; actor: SkillAuditActor },
  skillId: string,
): SkillRecord {
  const found = resolveTeamSkill(deps, skillId);
  if (found === null) throw new NotFoundError(`skill ${skillId}`);
  if (!isComputerSkill(found.skill)) {
    throw new HttpError(409, `skill ${skillId} is already managed by Cairn`);
  }
  const files: SkillFileBody[] = [];
  for (const path of listSkillFiles(found.dir)) {
    const content = readSkillFile(found.dir, path);
    if (content === null) {
      throw new NotFoundError(`skill file ${skillId}/${path}`);
    }
    files.push({ path, content });
  }
  const entry = files.find((f) => f.path === SKILL_ENTRY_FILE);
  const fm = entry === undefined ? {} : parseSkillFrontmatter(entry.content);
  const name = fm.name ?? found.skill.name;
  const description = fm.description ?? found.skill.description ?? name;
  return createLocalSkill(
    { db: deps.db, skillsDir: deps.skillsDir, teamId: deps.teamId, actor: deps.actor },
    { name, description, files },
  );
}
