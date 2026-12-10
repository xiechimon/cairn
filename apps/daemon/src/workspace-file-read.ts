import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  promises as fsPromises,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  WORKSPACE_FILE_LIMIT,
  type WorkspaceFileResult,
  workspaceFilePathSchema,
  workspaceFileResultSchema,
} from '@cairn/shared';
import { ensurePrivateDir } from './private-fs.js';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const INSTANCE_AAD = Buffer.from('cairn.workspace-file.instance.v1');
const ENCRYPTION_KEY_LABEL = 'cairn.workspace-file.encryption-key.v1';
const NONCE_KEY_LABEL = 'cairn.workspace-file.nonce-key.v1';
const INSTANCE_MAX_CHARS = 8192;
const MAX_CONCURRENT_READS = 4;

const REFUSAL_CODES: readonly string[] = [
  'ELOOP',
  'ENOTDIR',
  'ENXIO',
  'EACCES',
  'EPERM',
  'EOPNOTSUPP',
];

interface RootIdentity {
  dev: bigint;
  ino: bigint;
  birth: bigint;
}

interface InstancePayload {
  root: string;
  identity: RootIdentity;
}

type RootOpened =
  | { kind: 'ok'; fd: number; identity: RootIdentity }
  | { kind: 'missing' }
  | { kind: 'failed' };

export interface WorkspaceFileServiceOptions {
  keyPath: string;
  log?: (line: string) => void;
  onSupportChange?: () => void;
  maxConcurrent?: number;
}

export interface WorkspaceFileService {
  supported(): boolean;
  probe(): Promise<boolean>;
  bind(root: string): string | null;
  read(instance: string, path: string, signal?: AbortSignal): Promise<WorkspaceFileResult>;
}

function decodeText(bytes: Buffer): WorkspaceFileResult {
  if (bytes.byteLength > WORKSPACE_FILE_LIMIT) return { status: 'unsupported' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { status: 'unsupported' };
  }
  const parsed = workspaceFileResultSchema.safeParse({ status: 'ok', text });
  return parsed.success ? parsed.data : { status: 'unsupported' };
}

function readKeyFile(path: string): Buffer | null {
  try {
    const info = lstatSync(path);
    if (!info.isFile()) throw new Error('workspace file key is not a regular file');
    const material = /^[0-9a-f]{64}\s*$/.exec(readFileSync(path, 'utf8'));
    if (material === null)
      throw new Error('workspace file key is unreadable and was left untouched');
    if ((info.mode & 0o077) !== 0) chmodSync(path, 0o600);
    return Buffer.from(material[0].trim(), 'hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function loadOrCreateKey(path: string): Buffer {
  const existing = readKeyFile(path);
  if (existing !== null) return existing;
  ensurePrivateDir(dirname(path));
  const fresh = randomBytes(KEY_BYTES);
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, `${fresh.toString('hex')}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temporary, path);
    return fresh;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const raced = readKeyFile(path);
    if (raced === null) throw error;
    return raced;
  } finally {
    unlinkSync(temporary);
  }
}

function openRoot(root: string): RootOpened {
  let fd: number;
  try {
    fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
      ? { kind: 'missing' }
      : { kind: 'failed' };
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isDirectory()) {
      closeSync(fd);
      return { kind: 'missing' };
    }
    return {
      kind: 'ok',
      fd,
      identity: { dev: info.dev, ino: info.ino, birth: info.birthtimeNs },
    };
  } catch {
    closeSync(fd);
    return { kind: 'failed' };
  }
}

function sameIdentity(a: RootIdentity, b: RootIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birth === b.birth;
}

function isInside(root: string, target: string): boolean {
  const relation = relative(root, target);
  return (
    relation !== '' &&
    relation !== '..' &&
    !relation.startsWith(`..${sep}`) &&
    !isAbsolute(relation)
  );
}

async function classifyOpenError(error: unknown, targetPath: string): Promise<WorkspaceFileResult> {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return { status: 'gone' };
  if (code !== undefined && REFUSAL_CODES.includes(code)) {
    try {
      await fsPromises.lstat(targetPath);
      return { status: 'unsupported' };
    } catch {
      return { status: 'gone' };
    }
  }
  return { status: 'unavailable' };
}

async function readFileFromFd(handle: FileHandle, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= limit) {
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - total));
    const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
    if (bytesRead === 0) break;
    chunks.push(buf.subarray(0, bytesRead));
    total += bytesRead;
  }
  return total > limit ? null : Buffer.concat(chunks, total);
}

export function createWorkspaceFileService(
  options: WorkspaceFileServiceOptions,
): WorkspaceFileService {
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_READS;
  let key: { encryption: Buffer; nonce: Buffer } | null = null;
  let supported = false;
  let active = 0;

  const holdsKey = (root: string): boolean => {
    try {
      keys();
      const keyDirectory = realpathSync(dirname(options.keyPath));
      return isInside(root, join(keyDirectory, basename(options.keyPath)));
    } catch {
      return true;
    }
  };

  const keys = (): { encryption: Buffer; nonce: Buffer } => {
    if (key === null) {
      const master = loadOrCreateKey(options.keyPath);
      key = {
        encryption: createHmac('sha256', master).update(ENCRYPTION_KEY_LABEL).digest(),
        nonce: createHmac('sha256', master).update(NONCE_KEY_LABEL).digest(),
      };
    }
    return key;
  };

  const seal = (payload: InstancePayload): string | null => {
    const plaintext = Buffer.from(
      JSON.stringify({
        r: payload.root,
        d: payload.identity.dev.toString(),
        i: payload.identity.ino.toString(),
        b: payload.identity.birth.toString(),
      }),
      'utf8',
    );
    const { encryption, nonce: nonceKey } = keys();
    const nonce = createHmac('sha256', nonceKey)
      .update(plaintext)
      .digest()
      .subarray(0, NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', encryption, nonce);
    cipher.setAAD(INSTANCE_AAD);
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const instance = Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url');
    return instance.length <= INSTANCE_MAX_CHARS ? instance : null;
  };

  const open = (instance: string): InstancePayload | null => {
    if (instance.length > INSTANCE_MAX_CHARS) return null;
    const raw = Buffer.from(instance, 'base64url');
    if (raw.toString('base64url') !== instance || raw.byteLength <= NONCE_BYTES + TAG_BYTES) {
      return null;
    }
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        keys().encryption,
        raw.subarray(0, NONCE_BYTES),
      );
      decipher.setAAD(INSTANCE_AAD);
      decipher.setAuthTag(raw.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
      const text = Buffer.concat([
        decipher.update(raw.subarray(NONCE_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8');
      const parsed = JSON.parse(text) as { r?: unknown; d?: unknown; i?: unknown; b?: unknown };
      if (
        typeof parsed.r !== 'string' ||
        !isAbsolute(parsed.r) ||
        typeof parsed.d !== 'string' ||
        typeof parsed.i !== 'string' ||
        typeof parsed.b !== 'string'
      ) {
        return null;
      }
      return {
        root: parsed.r,
        identity: { dev: BigInt(parsed.d), ino: BigInt(parsed.i), birth: BigInt(parsed.b) },
      };
    } catch {
      return null;
    }
  };

  const readThroughNode = async (
    root: string,
    expected: RootIdentity,
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<WorkspaceFileResult> => {
    if (signal?.aborted) return { status: 'unavailable' };
    const parts = path.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))) {
      return { status: 'unsupported' };
    }

    const opened = openRoot(root);
    if (opened.kind === 'missing') return { status: 'gone' };
    if (opened.kind === 'failed') return { status: 'unavailable' };

    let fileHandle: FileHandle | null = null;
    try {
      if (!sameIdentity(opened.identity, expected)) return { status: 'gone' };

      let currentPath = root;
      for (const dirName of parts.slice(0, -1)) {
        if (signal?.aborted) return { status: 'unavailable' };
        currentPath = join(currentPath, dirName);
        let dirHandle: FileHandle;
        try {
          dirHandle = await fsPromises.open(
            currentPath,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
        } catch (error) {
          return await classifyOpenError(error, currentPath);
        }
        try {
          const dirStat = await dirHandle.stat({ bigint: true });
          if (!dirStat.isDirectory()) return { status: 'unsupported' };
          const realDir = await fsPromises.realpath(currentPath);
          if (realDir !== currentPath) return { status: 'unsupported' };
        } finally {
          await dirHandle.close();
        }
      }

      if (signal?.aborted) return { status: 'unavailable' };
      const targetPath = join(currentPath, parts[parts.length - 1] ?? '');
      try {
        fileHandle = await fsPromises.open(
          targetPath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY,
        );
      } catch (error) {
        return await classifyOpenError(error, targetPath);
      }

      const info = await fileHandle.stat({ bigint: true });
      if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(WORKSPACE_FILE_LIMIT)) {
        return { status: 'unsupported' };
      }

      // Guard against an ancestor directory being swapped for a symlink before open().
      const realTarget = await fsPromises.realpath(targetPath);
      if (realTarget !== targetPath) return { status: 'unsupported' };
      const linfo = await fsPromises.lstat(targetPath, { bigint: true });
      if (!linfo.isFile() || linfo.dev !== info.dev || linfo.ino !== info.ino) {
        return { status: 'unsupported' };
      }

      if (signal?.aborted) return { status: 'unavailable' };
      const bytes = await readFileFromFd(fileHandle, WORKSPACE_FILE_LIMIT);
      if (bytes === null) return { status: 'unsupported' };

      const after = await fileHandle.stat({ bigint: true });
      if (after.nlink !== 1n || after.ino !== info.ino || after.dev !== info.dev) {
        return { status: 'unsupported' };
      }
      const realAfter = await fsPromises.realpath(targetPath);
      if (realAfter !== targetPath) return { status: 'unsupported' };
      const linfoAfter = await fsPromises.lstat(targetPath, { bigint: true });
      if (!linfoAfter.isFile() || linfoAfter.dev !== info.dev || linfoAfter.ino !== info.ino) {
        return { status: 'unsupported' };
      }

      return decodeText(bytes);
    } catch {
      return { status: 'unavailable' };
    } finally {
      await fileHandle?.close();
      closeSync(opened.fd);
    }
  };

  return {
    supported: () => supported,

    async probe() {
      if (!supported) {
        supported = true;
        options.onSupportChange?.();
      }
      return true;
    },

    bind(root) {
      if (!isAbsolute(root)) return null;
      try {
        const real = realpathSync(root);
        if (real === '/' || holdsKey(real)) return null;
        const opened = openRoot(real);
        if (opened.kind !== 'ok') return null;
        closeSync(opened.fd);
        if (opened.identity.birth <= 0n) return null;
        return seal({ root: real, identity: opened.identity });
      } catch (error) {
        options.log?.(
          `workspace file binding failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }
    },

    async read(instance, path, signal) {
      if (!workspaceFilePathSchema.safeParse(path).success) return { status: 'unsupported' };
      let payload: InstancePayload | null;
      try {
        payload = open(instance);
      } catch {
        return { status: 'unavailable' };
      }
      if (payload === null) return { status: 'gone' };
      if (holdsKey(payload.root)) return { status: 'unsupported' };
      if (signal?.aborted || active >= maxConcurrent) return { status: 'unavailable' };
      active += 1;
      try {
        return await readThroughNode(payload.root, payload.identity, path, signal);
      } finally {
        active -= 1;
      }
    },
  };
}
