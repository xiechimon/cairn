import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  type BoundGitCredentials,
  conversationWipRef,
  WIP_BUNDLE_MAX_BYTES,
  type WipBundleMeta,
  type WipBundlePutMeta,
} from '@cairn/shared';
import { gitCredentialEnv, machineGitEnv, runGit, runGitOk } from './git.js';

const WIP_DIRTY_MARKER = 'cairn-wip-checkpoint:dirty';
const WIP_STATE_FILE = 'cairn-wip-state.json';
const WIP_BUNDLE_TEMP_REF = 'refs/cairn/wip-bundle';
const WIP_RESTORE_TEMP_REF = 'refs/cairn/wip-restore';

export interface WipBundleClient {
  getWipBundleMeta(conversationId: string, signal?: AbortSignal): Promise<WipBundleMeta>;
  putWipBundle(
    conversationId: string,
    meta: WipBundlePutMeta,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ conflict: true; currentVersion: number } | { conflict: false; version: number }>;
  getWipBundle(
    conversationId: string,
    signal?: AbortSignal,
    expectedVersion?: number,
  ): Promise<Uint8Array>;
}

export function isWipBundleClient(
  candidate: Partial<WipBundleClient> | undefined,
): candidate is WipBundleClient {
  return (
    candidate !== undefined &&
    typeof candidate.getWipBundleMeta === 'function' &&
    typeof candidate.putWipBundle === 'function' &&
    typeof candidate.getWipBundle === 'function'
  );
}

interface LocalWipState {
  conversationId: string;
  lastFingerprint?: string;
  lastSyncedWipSha?: string;
  lastSyncedVersion?: number;
  bundleVersion?: number;
}

function remoteGitEnv(credentials: BoundGitCredentials | null): NodeJS.ProcessEnv {
  return credentials !== null ? gitCredentialEnv(credentials) : machineGitEnv();
}

async function resolveGitDir(cwd: string): Promise<string> {
  const raw = await runGitOk(['rev-parse', '--git-dir'], { cwd });
  return resolve(cwd, raw);
}

function readLocalWipState(statePath: string, conversationId: string): LocalWipState {
  if (!existsSync(statePath)) return { conversationId };
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<LocalWipState>;
    if (typeof parsed !== 'object' || parsed === null || parsed.conversationId !== conversationId) {
      return { conversationId };
    }
    return {
      conversationId,
      ...(typeof parsed.lastFingerprint === 'string'
        ? { lastFingerprint: parsed.lastFingerprint }
        : {}),
      ...(typeof parsed.lastSyncedWipSha === 'string'
        ? { lastSyncedWipSha: parsed.lastSyncedWipSha }
        : {}),
      ...(typeof parsed.lastSyncedVersion === 'number' && Number.isInteger(parsed.lastSyncedVersion)
        ? { lastSyncedVersion: parsed.lastSyncedVersion }
        : {}),
      ...(typeof parsed.bundleVersion === 'number' && Number.isInteger(parsed.bundleVersion)
        ? { bundleVersion: parsed.bundleVersion }
        : {}),
    };
  } catch {
    return { conversationId };
  }
}

function writeLocalWipState(statePath: string, state: LocalWipState): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, statePath);
}

async function snapshotWorkingTree(
  cwd: string,
  gitDir: string,
): Promise<{
  headSha: string;
  wipTreeSha: string;
  hasWipCommit: boolean;
  targetSha: string;
  fingerprint: string;
}> {
  const headSha = await runGitOk(['rev-parse', 'HEAD'], { cwd });
  const headTreeSha = await runGitOk(['rev-parse', 'HEAD^{tree}'], { cwd });
  const scratchDir = join(tmpdir(), `cairn-wip-${randomUUID()}`);
  mkdirSync(scratchDir, { recursive: true });
  const tempIndex = join(scratchDir, 'index');
  const realIndex = join(gitDir, 'index');
  try {
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tempIndex);
    }
    const env = { GIT_INDEX_FILE: tempIndex };
    await runGitOk(['-c', 'core.autocrlf=false', 'add', '-A'], { cwd, env });
    const wipTreeSha = await runGitOk(['write-tree'], { cwd, env });
    const hasWipCommit = wipTreeSha !== headTreeSha;
    let targetSha = headSha;
    if (hasWipCommit) {
      const identityRaw = await runGitOk(['log', '-1', '--format=%an%n%ae', headSha], { cwd });
      const [authorName = '', authorEmail = ''] = identityRaw.split('\n');
      const commitEnv: NodeJS.ProcessEnv =
        authorName !== '' && authorEmail !== ''
          ? {
              GIT_AUTHOR_NAME: authorName,
              GIT_AUTHOR_EMAIL: authorEmail,
              GIT_COMMITTER_NAME: authorName,
              GIT_COMMITTER_EMAIL: authorEmail,
            }
          : {};
      targetSha = await runGitOk(
        ['commit-tree', wipTreeSha, '-p', headSha, '-m', `${WIP_DIRTY_MARKER}\n\nhead:${headSha}`],
        { cwd, env: commitEnv },
      );
    }
    return {
      headSha,
      wipTreeSha,
      hasWipCommit,
      targetSha,
      fingerprint: `${headSha}:${wipTreeSha}`,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

async function findUpstreamBaseSha(cwd: string, headSha: string): Promise<string | null> {
  const upstream = await runGit(['rev-parse', '--verify', '--quiet', '@{u}'], { cwd });
  if (upstream.code === 0 && upstream.stdout.trim() !== '') {
    const mergeBase = await runGit(['merge-base', headSha, upstream.stdout.trim()], { cwd });
    if (mergeBase.code === 0 && mergeBase.stdout.trim() !== '') {
      return mergeBase.stdout.trim();
    }
  }
  const roots = await runGit(['rev-list', '--max-parents=0', 'HEAD'], { cwd });
  const firstRoot = roots.code === 0 ? roots.stdout.trim().split('\n')[0]?.trim() : '';
  return firstRoot && firstRoot !== headSha ? firstRoot : null;
}

async function hasUnpushedCommits(cwd: string): Promise<boolean> {
  const count = await runGit(['rev-list', '--count', '@{u}..HEAD'], { cwd });
  if (count.code !== 0) return false;
  return Number(count.stdout.trim()) > 0;
}

async function applyDirtyWipTree(cwd: string, baseSha: string, wipTreeRef: string): Promise<void> {
  await runGitOk(['reset', '--hard', baseSha], { cwd });
  await runGitOk(['read-tree', '-u', '--reset', `${wipTreeRef}^{tree}`], { cwd });
  await runGitOk(['reset', '--mixed', 'HEAD'], { cwd });
}

async function deleteTempRef(cwd: string, ref: string): Promise<void> {
  await runGit(['update-ref', '-d', ref], { cwd });
}

type WipTransport = 'hosted-ref' | 'bundle';

function resolveWipTransport(repoKind: string): WipTransport | null {
  if (repoKind === 'hosted') return 'hosted-ref';
  if (repoKind === 'github') return 'bundle';
  return null;
}

export async function saveRepoWipCheckpoint(input: {
  cwd: string;
  conversationId: string;
  repo: { kind: string; cloneUrl: string };
  credentials: BoundGitCredentials | null;
  bundleClient?: WipBundleClient;
  signal?: AbortSignal;
}): Promise<{
  uploaded: boolean;
  skipped?: 'local' | 'readonly';
  conflict?: boolean;
  version?: number;
}> {
  const transport = resolveWipTransport(input.repo.kind);
  if (transport === null) {
    return { uploaded: false, skipped: 'local' };
  }
  if (transport === 'bundle' && input.bundleClient === undefined) {
    return { uploaded: false, skipped: 'readonly' };
  }
  if (!existsSync(join(input.cwd, '.git'))) {
    return { uploaded: false };
  }

  const gitDir = await resolveGitDir(input.cwd);
  const statePath = join(gitDir, WIP_STATE_FILE);
  const state = readLocalWipState(statePath, input.conversationId);
  const snap = await snapshotWorkingTree(input.cwd, gitDir);

  if (state.lastFingerprint === snap.fingerprint) {
    return { uploaded: false };
  }

  if (input.repo.kind === 'hosted') {
    const unpushed = await hasUnpushedCommits(input.cwd);
    if (!snap.hasWipCommit && !unpushed && state.lastSyncedWipSha === undefined) {
      return { uploaded: false };
    }
    const env = remoteGitEnv(input.credentials);
    const wipRef = conversationWipRef(input.conversationId);
    await runGitOk(['push', 'origin', `+${snap.targetSha}:${wipRef}`], { cwd: input.cwd, env });
    writeLocalWipState(statePath, {
      ...state,
      lastFingerprint: snap.fingerprint,
      lastSyncedWipSha: snap.targetSha,
    });
    return { uploaded: true };
  }

  const bundleClient = input.bundleClient;
  if (bundleClient === undefined) {
    return { uploaded: false, skipped: 'readonly' };
  }
  const baseSha = await findUpstreamBaseSha(input.cwd, snap.headSha);
  const hasNewCommits = baseSha !== null && baseSha !== snap.headSha;
  if (!snap.hasWipCommit && !hasNewCommits && state.bundleVersion === undefined) {
    return { uploaded: false };
  }

  const scratchDir = join(tmpdir(), `cairn-wip-bundle-${randomUUID()}`);
  mkdirSync(scratchDir, { recursive: true });
  const bundlePath = join(scratchDir, 'checkpoint.bundle');
  try {
    await runGitOk(['update-ref', WIP_BUNDLE_TEMP_REF, snap.targetSha], { cwd: input.cwd });
    let rangeSpec = WIP_BUNDLE_TEMP_REF;
    if (baseSha !== null && baseSha !== snap.targetSha) {
      const ancestor = await runGit(['merge-base', '--is-ancestor', baseSha, snap.headSha], {
        cwd: input.cwd,
      });
      if (ancestor.code === 0) {
        rangeSpec = `${baseSha}..${WIP_BUNDLE_TEMP_REF}`;
      }
    } else if (baseSha !== null && baseSha === snap.targetSha) {
      const parentCheck = await runGit(['rev-parse', '--verify', '--quiet', `${baseSha}~1`], {
        cwd: input.cwd,
      });
      if (parentCheck.code === 0) {
        rangeSpec = `${baseSha}~1..${WIP_BUNDLE_TEMP_REF}`;
      }
    }
    await runGitOk(['bundle', 'create', bundlePath, rangeSpec], { cwd: input.cwd });
    const bytes = new Uint8Array(readFileSync(bundlePath));
    if (bytes.byteLength > WIP_BUNDLE_MAX_BYTES) {
      throw new Error(`WIP git bundle exceeds ${WIP_BUNDLE_MAX_BYTES} bytes (${bytes.byteLength})`);
    }

    const expectedVersion = state.lastSyncedVersion ?? state.bundleVersion ?? 0;
    const putRes = await bundleClient.putWipBundle(
      input.conversationId,
      {
        expectedVersion,
        headSha: snap.headSha,
        baseSha,
        hasWipCommit: snap.hasWipCommit,
      },
      bytes,
      input.signal,
    );
    if (putRes.conflict) {
      return { uploaded: false, conflict: true };
    }
    writeLocalWipState(statePath, {
      ...state,
      lastFingerprint: snap.fingerprint,
      bundleVersion: putRes.version,
      lastSyncedVersion: putRes.version,
    });
    return { uploaded: true, version: putRes.version };
  } finally {
    await deleteTempRef(input.cwd, WIP_BUNDLE_TEMP_REF);
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export async function restoreRepoWipCheckpoint(input: {
  cwd: string;
  conversationId: string;
  repo: { kind: string; cloneUrl: string };
  credentials: BoundGitCredentials | null;
  bundleClient?: WipBundleClient;
  signal?: AbortSignal;
}): Promise<{ restored: boolean; skipped?: 'local' | 'readonly' | 'unchanged' | 'none' }> {
  const transport = resolveWipTransport(input.repo.kind);
  if (transport === null) {
    return { restored: false, skipped: 'local' };
  }
  if (transport === 'bundle' && input.bundleClient === undefined) {
    return { restored: false, skipped: 'readonly' };
  }
  if (!existsSync(join(input.cwd, '.git'))) {
    return { restored: false, skipped: 'none' };
  }

  const gitDir = await resolveGitDir(input.cwd);
  const statePath = join(gitDir, WIP_STATE_FILE);
  const state = readLocalWipState(statePath, input.conversationId);
  const env = remoteGitEnv(input.credentials);

  if (input.repo.kind === 'hosted') {
    const wipRef = conversationWipRef(input.conversationId);
    try {
      const fetchRes = await runGit(['fetch', 'origin', `+${wipRef}:${WIP_RESTORE_TEMP_REF}`], {
        cwd: input.cwd,
        env,
      });
      if (fetchRes.code !== 0) {
        return { restored: false, skipped: 'none' };
      }
      const wipSha = await runGitOk(['rev-parse', WIP_RESTORE_TEMP_REF], { cwd: input.cwd });
      if (state.lastSyncedWipSha === wipSha) {
        return { restored: false, skipped: 'unchanged' };
      }
      const message = await runGitOk(['show', '-s', '--format=%B', WIP_RESTORE_TEMP_REF], {
        cwd: input.cwd,
      });
      if (message.startsWith(WIP_DIRTY_MARKER)) {
        const baseSha = await runGitOk(['rev-parse', `${WIP_RESTORE_TEMP_REF}^1`], {
          cwd: input.cwd,
        });
        await applyDirtyWipTree(input.cwd, baseSha, WIP_RESTORE_TEMP_REF);
      } else {
        await runGitOk(['reset', '--hard', wipSha], { cwd: input.cwd });
      }
      const after = await snapshotWorkingTree(input.cwd, gitDir);
      writeLocalWipState(statePath, {
        ...state,
        lastFingerprint: after.fingerprint,
        lastSyncedWipSha: wipSha,
      });
      return { restored: true };
    } finally {
      await deleteTempRef(input.cwd, WIP_RESTORE_TEMP_REF);
    }
  }

  const bundleClient = input.bundleClient;
  if (bundleClient === undefined) {
    return { restored: false, skipped: 'readonly' };
  }
  const meta = await bundleClient.getWipBundleMeta(input.conversationId, input.signal);
  if (meta.version === 0 || meta.headSha === null) {
    return { restored: false, skipped: 'none' };
  }
  if (state.lastSyncedVersion === meta.version) {
    return { restored: false, skipped: 'unchanged' };
  }

  const bytes = await bundleClient.getWipBundle(input.conversationId, input.signal, meta.version);
  const scratchDir = join(tmpdir(), `cairn-wip-restore-${randomUUID()}`);
  mkdirSync(scratchDir, { recursive: true });
  const bundlePath = join(scratchDir, 'checkpoint.bundle');
  try {
    writeFileSync(bundlePath, bytes);
    let verify = await runGit(['bundle', 'verify', bundlePath], { cwd: input.cwd });
    if (verify.code !== 0) {
      await runGit(['fetch', 'origin'], { cwd: input.cwd, env });
      verify = await runGit(['bundle', 'verify', bundlePath], { cwd: input.cwd });
      if (verify.code !== 0) {
        throw new Error(`git bundle verify failed: ${verify.stderr || verify.stdout}`);
      }
    }
    const unbundled = await runGitOk(['bundle', 'unbundle', bundlePath], { cwd: input.cwd });
    const unbundledSha = unbundled
      .split('\n')
      .map((line) => line.trim().split(/\s+/)[0] ?? '')
      .find((sha) => /^[0-9a-f]{40,64}$/.test(sha));
    if (unbundledSha === undefined) {
      throw new Error('WIP bundle contained no refs');
    }

    if (meta.hasWipCommit) {
      await applyDirtyWipTree(input.cwd, meta.headSha, unbundledSha);
    } else {
      await runGitOk(['reset', '--hard', meta.headSha], { cwd: input.cwd });
    }
    const after = await snapshotWorkingTree(input.cwd, gitDir);
    writeLocalWipState(statePath, {
      ...state,
      lastFingerprint: after.fingerprint,
      bundleVersion: meta.version,
      lastSyncedVersion: meta.version,
    });
    return { restored: true };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
