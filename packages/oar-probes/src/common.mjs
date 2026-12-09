import { execSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROBE_SCHEMA = 'cairn.oar-probe-result.v1';

export function repoRoot() {
  return path.resolve(new URL('../../../', import.meta.url).pathname);
}

export function outDir() {
  return process.env.CAIRN_PROBE_OUT ?? path.join(repoRoot(), '.cairn-probe-results');
}

export function nowIso() {
  return new Date().toISOString();
}

export function gitHead() {
  try {
    return execSync('git rev-parse HEAD', { cwd: repoRoot(), encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

export function hostInfo() {
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    osRelease: os.release(),
    node: process.version,
  };
}

const SECRET_NAME =
  /(token|secret|password|passwd|api[-_]?key|authorization|cookie|credential|refresh|access[-_]?key)/i;
const SECRET_VALUE =
  /(sk-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g;

export function redact(value, key = '') {
  if (typeof value === 'string') {
    if (SECRET_NAME.test(key) && value.length >= 4) return '[REDACTED]';
    return value.replace(SECRET_VALUE, '[REDACTED]').slice(0, 4000);
  }
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [childKey, childValue] of Object.entries(value))
      out[childKey] = redact(childValue, childKey);
    return out;
  }
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message), code: value.code };
  }
  return value;
}

export function jsonable(value) {
  return JSON.parse(JSON.stringify(redact(value)));
}

export function writeArtifact(kind, data) {
  const dir = outDir();
  mkdirSync(dir, { recursive: true });
  const stamp = nowIso().replaceAll(':', '-').replaceAll('.', '-');
  const file = path.join(dir, `${stamp}-${kind}-${randomUUID().slice(0, 8)}.json`);
  const payload = jsonable({
    schema: PROBE_SCHEMA,
    kind,
    at: nowIso(),
    gitHead: gitHead(),
    host: hostInfo(),
    ...data,
  });
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return { file, payload };
}

export async function step(name, fn, timeoutMs = 30_000) {
  const started = Date.now();
  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`probe step timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    return { name, ok: true, durationMs: Date.now() - started, result: jsonable(result) };
  } catch (error) {
    return { name, ok: false, durationMs: Date.now() - started, error: jsonable(error) };
  } finally {
    clearTimeout(timer);
  }
}

export function commandInfo(command, args = ['--version'], timeoutMs = 5000) {
  const which = spawnSync('sh', ['-lc', `command -v ${shellQuote(command)}`], {
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  const bin = which.status === 0 ? which.stdout.trim().split('\n')[0] : null;
  if (!bin) return { command, installed: false };
  const version = spawnSync(bin, args, { encoding: 'utf8', timeout: timeoutMs });
  return {
    command,
    installed: true,
    path: bin,
    version: version.status === 0 ? firstLine(version.stdout || version.stderr) : null,
    exitCode: version.status,
    error: version.error ? String(version.error.message) : undefined,
  };
}

function firstLine(text) {
  return (
    String(text ?? '')
      .trim()
      .split('\n')[0]
      ?.slice(0, 300) || null
  );
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function digestObject(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

export function readPackageVersion(packageName) {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL(`../node_modules/${packageName}/package.json`, import.meta.url), 'utf8'),
    );
    return pkg.version ?? null;
  } catch {
    return null;
  }
}

export function ensureNotCommittedArtifactPath(file) {
  const root = repoRoot();
  if (!file.startsWith(path.join(root, '.cairn-probe-results'))) return;
  if (existsSync(file)) return;
}
