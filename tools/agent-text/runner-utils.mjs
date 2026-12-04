import { spawnSync } from 'node:child_process';

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export function optionValue(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? null);
}

function git(workDir, args) {
  return spawnSync('git', args, {
    cwd: workDir,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER_BYTES,
  });
}

export function changedFilesSince(workDir, baseline) {
  const committed = git(workDir, ['diff', '--name-only', '-z', baseline]);
  const dirty = git(workDir, ['status', '--porcelain', '-z']);
  if (committed.status !== 0 || dirty.status !== 0) return [];
  const files = new Set();
  for (const name of committed.stdout.split('\0')) if (name !== '') files.add(name);
  const entries = dirty.stdout.split('\0');
  for (let index = 0; index < entries.length; index += 1) {
    const line = entries[index];
    if (line === undefined || line === '') continue;
    if (line.startsWith('R ') || line.startsWith('C ')) index += 1;
    const name = line.slice(3);
    if (name !== '') files.add(name);
  }
  return [...files].sort();
}

export function parseJudgeOutput(text) {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = trimmed.lastIndexOf('{');
  if (start === -1) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start));
    if (![0, 0.5, 1].includes(parsed.score)) return null;
    return { score: parsed.score, reason: String(parsed.reason ?? '') };
  } catch {
    return null;
  }
}
