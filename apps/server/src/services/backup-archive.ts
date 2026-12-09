import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gunzipSync, gzipSync } from 'node:zlib';
import { Header as TarHeader, Parser as TarParser } from 'tar';

const TAR_BLOCK = 512;
const BACKUP_ENVELOPE_MAGIC = Buffer.from('CAIRNBAK\x01', 'binary');
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_ARCHIVE_FILES = 50_000;
const MAX_ARCHIVE_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_STREAM_MAX_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_COMPRESSED_BYTES = 256 * 1024 * 1024;

export interface TarEntry {
  path: string;
  content: Buffer;
  mode: number;
}

export interface TarExtractLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxCompressedBytes?: number;
}

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function assertSafeRelativePath(rawPath: string): string {
  const posix = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (
    posix === '' ||
    posix.startsWith('/') ||
    posix.includes('\0') ||
    posix.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new Error(`unsafe backup archive path: ${rawPath}`);
  }
  return posix;
}

function normalizeTarError(error: unknown): Error {
  if (error instanceof Error && error.message.startsWith('TAR_ENTRY_INVALID')) {
    return new Error(`malformed tar entry size or header: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function packTarGz(entries: readonly TarEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const mtime = new Date();
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of sorted) {
    const safePath = assertSafeRelativePath(entry.path);
    const hdrBuf = Buffer.alloc(TAR_BLOCK, 0);
    new TarHeader({
      path: safePath,
      mode: entry.mode & 0o777,
      size: entry.content.length,
      type: 'File',
      mtime,
    }).encode(hdrBuf, 0);
    chunks.push(hdrBuf);
    if (entry.content.length > 0) {
      chunks.push(entry.content);
      const rem = entry.content.length % TAR_BLOCK;
      if (rem !== 0) chunks.push(Buffer.alloc(TAR_BLOCK - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
  return gzipSync(Buffer.concat(chunks), { level: 6 });
}

export function unpackTarGz(archive: Buffer): TarEntry[] {
  const raw = gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE_TOTAL_BYTES });
  const parser = new TarParser({ strict: true });
  const entries: TarEntry[] = [];
  let totalBytes = 0;
  let current: { path: string; mode: number; chunks: Buffer[] } | null = null;

  const drain = (): void => {
    try {
      while (true) {
        const ev = parser.next();
        if (!ev || ev.type === 'end') break;
        if (ev.type === 'entry') {
          if (ev.entry.type === 'File') {
            current = {
              path: assertSafeRelativePath(ev.entry.path),
              mode: (ev.entry.mode ?? 0o600) & 0o777,
              chunks: [],
            };
          } else if (ev.entry.type === 'Directory') {
            assertSafeRelativePath(ev.entry.path);
            current = null;
          } else {
            throw new Error(`unsupported tar entry type ${ev.entry.type} for ${ev.entry.path}`);
          }
        } else if (ev.type === 'body' && current !== null) {
          totalBytes += ev.data.length;
          if (totalBytes > MAX_ARCHIVE_TOTAL_BYTES) {
            throw new Error('backup archive exceeds safe extraction limits');
          }
          current.chunks.push(Buffer.from(ev.data));
        } else if (ev.type === 'entryEnd' && current !== null) {
          entries.push({
            path: current.path,
            content: Buffer.concat(current.chunks),
            mode: current.mode,
          });
          if (entries.length > MAX_ARCHIVE_FILES) {
            throw new Error('backup archive exceeds safe extraction limits');
          }
          current = null;
        }
      }
    } catch (error) {
      throw normalizeTarError(error);
    }
  };

  parser.push(raw);
  drain();
  parser.end();
  drain();
  const leftover = current as { path: string } | null;
  if (leftover !== null) {
    throw new Error(`truncated tar entry: ${leftover.path}`);
  }
  return entries;
}

export async function extractTarGzStreamToDir(
  source: Buffer | Readable,
  destDir: string,
  limits: TarExtractLimits = {},
): Promise<void> {
  const maxFiles = limits.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_STREAM_MAX_BYTES;
  const maxCompressedBytes = limits.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES;
  if (Buffer.isBuffer(source)) {
    if (source.length === 0) throw new Error('backup archive is empty');
    if (source.length > maxCompressedBytes) {
      throw new Error('backup archive exceeds safe extraction limits');
    }
  }
  const resolvedRoot = resolve(destDir);
  mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });

  let compressedBytes = 0;
  let totalUncompressedBytes = 0;
  let fileCount = 0;
  const seenPaths = new Set<string>();
  const parser = new TarParser({ strict: true });
  let currentFd: number | null = null;
  let currentTarget = '';
  let ended = false;
  let trailingZeroArchiveError: Error | null = null;

  const closeActiveFd = () => {
    if (currentFd !== null) {
      try {
        closeSync(currentFd);
      } catch {}
      currentFd = null;
    }
  };

  const drainParser = () => {
    try {
      while (true) {
        const ev = parser.next();
        if (!ev) break;
        if (ev.type === 'end') {
          ended = true;
          break;
        }
        if (ev.type === 'entry') {
          if (ev.entry.type === 'File') {
            const safeRel = assertSafeRelativePath(ev.entry.path);
            if (seenPaths.has(safeRel)) {
              throw new Error(`duplicate backup archive entry: ${safeRel}`);
            }
            seenPaths.add(safeRel);
            fileCount += 1;
            if (fileCount > maxFiles) {
              throw new Error('backup archive exceeds safe extraction limits');
            }
            const target = resolve(resolvedRoot, normalize(safeRel));
            if (!target.startsWith(`${resolvedRoot}${sep}`)) {
              throw new Error(`archive entry escapes destination: ${safeRel}`);
            }
            mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
            currentFd = openSync(target, 'w', 0o600);
            currentTarget = target;
          } else if (ev.entry.type === 'Directory') {
            assertSafeRelativePath(ev.entry.path);
          } else {
            throw new Error(`unsupported tar entry type ${ev.entry.type} for ${ev.entry.path}`);
          }
        } else if (ev.type === 'body' && currentFd !== null) {
          let written = 0;
          while (written < ev.data.length) {
            written += writeSync(currentFd, ev.data, written, ev.data.length - written);
          }
        } else if (ev.type === 'entryEnd' && currentFd !== null) {
          closeActiveFd();
          chmodSync(currentTarget, 0o600);
          currentTarget = '';
        }
      }
    } catch (error) {
      if (
        fileCount === 0 &&
        error instanceof Error &&
        error.message.startsWith('TAR_BAD_ARCHIVE')
      ) {
        trailingZeroArchiveError = error;
        return;
      }
      throw normalizeTarError(error);
    }
  };

  const compressedMeter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressedBytes += chunk.length;
      if (compressedBytes > maxCompressedBytes) {
        callback(new Error('backup archive exceeds safe extraction limits'));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (compressedBytes === 0) {
        callback(new Error('backup archive is empty'));
        return;
      }
      callback();
    },
  });

  const tarExtractor = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        totalUncompressedBytes += chunk.length;
        if (totalUncompressedBytes > maxTotalBytes) {
          throw new Error('backup archive exceeds safe extraction limits');
        }
        parser.push(chunk);
        drainParser();
        callback();
      } catch (error) {
        closeActiveFd();
        callback(normalizeTarError(error));
      }
    },
    final(callback) {
      try {
        parser.end();
        drainParser();
        if (trailingZeroArchiveError !== null) {
          throw trailingZeroArchiveError;
        }
        if (currentFd !== null || !ended) {
          throw new Error('truncated tar entry in backup archive');
        }
        callback();
      } catch (error) {
        closeActiveFd();
        callback(normalizeTarError(error));
      }
    },
  });

  const inputStream = Buffer.isBuffer(source) ? Readable.from([source]) : source;
  try {
    await pipeline(
      inputStream,
      compressedMeter,
      createGunzip({ chunkSize: 64 * 1024 }),
      tarExtractor,
    );
  } finally {
    closeActiveFd();
  }
}

export function collectDirectoryEntries(rootDir: string): TarEntry[] {
  const entries: TarEntry[] = [];
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        walk(full);
      } else if (item.isFile()) {
        const rel = relative(rootDir, full).split(sep).join('/');
        const mode = statSync(full).mode & 0o777;
        entries.push({
          path: assertSafeRelativePath(rel),
          content: readFileSync(full),
          mode: mode === 0 ? 0o600 : mode,
        });
      }
    }
  };
  walk(rootDir);
  return entries;
}

export function extractEntriesToDir(entries: readonly TarEntry[], destDir: string): void {
  const resolvedRoot = resolve(destDir);
  mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const safeRel = assertSafeRelativePath(entry.path);
    const target = resolve(resolvedRoot, normalize(safeRel));
    if (!target.startsWith(`${resolvedRoot}${sep}`)) {
      throw new Error(`archive entry escapes destination: ${entry.path}`);
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, entry.content, { mode: 0o600 });
    chmodSync(target, 0o600);
  }
}

export function encryptBackupPayload(plaintext: Buffer, key: Buffer, aad: string): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new Error(`backup encryption key must be ${KEY_BYTES} bytes`);
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([BACKUP_ENVELOPE_MAGIC, iv, ciphertext, cipher.getAuthTag()]);
}

export function decryptBackupPayload(payload: Buffer, key: Buffer, aad: string): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new Error(`backup encryption key must be ${KEY_BYTES} bytes`);
  }
  const minLength = BACKUP_ENVELOPE_MAGIC.length + IV_BYTES + TAG_BYTES;
  if (
    payload.length < minLength ||
    !payload.subarray(0, BACKUP_ENVELOPE_MAGIC.length).equals(BACKUP_ENVELOPE_MAGIC)
  ) {
    throw new Error('unrecognized or truncated backup archive envelope');
  }
  const body = payload.subarray(BACKUP_ENVELOPE_MAGIC.length);
  const iv = body.subarray(0, IV_BYTES);
  const tag = body.subarray(body.length - TAG_BYTES);
  const ciphertext = body.subarray(IV_BYTES, body.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function resolveBackupEncryptionKey(dataDir: string, envKeyBase64: string | null): Buffer {
  if (envKeyBase64 !== null && envKeyBase64.trim() !== '') {
    const key = Buffer.from(envKeyBase64.trim(), 'base64');
    if (key.length !== KEY_BYTES) {
      throw new Error(`CAIRN_BACKUP_ENCRYPTION_KEY must be base64 of ${KEY_BYTES} bytes`);
    }
    return key;
  }
  const keyPath = join(dataDir, 'backup.key');
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  if (!existsSync(keyPath)) {
    writeFileSync(keyPath, `${randomBytes(KEY_BYTES).toString('base64')}\n`, { mode: 0o600 });
    chmodSync(keyPath, 0o600);
  }
  const key = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(`backup keyfile malformed: ${keyPath}`);
  }
  return key;
}
