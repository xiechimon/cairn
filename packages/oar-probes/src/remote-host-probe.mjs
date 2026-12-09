import { execFileSync } from 'node:child_process';
import { step, writeArtifact } from './common.mjs';

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function ssh(host, script, timeout = 20_000) {
  return execFileSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, `zsh -lic ${shQuote(script)}`],
    { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 },
  );
}

function probe(host, repoHint) {
  const versionsScript =
    'for x in node pnpm claude devin pi agy antigravity rex; do p=$(command -v $x 2>/dev/null); if [ -n "$p" ]; then v=$($x --version 2>/dev/null | head -1); echo "$x|$p|$v"; else echo "$x|missing|"; fi; done';
  const versions = Object.fromEntries(
    ssh(host, versionsScript)
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, path, version] = line.split('|');
        return [name, { installed: path !== 'missing' && Boolean(path), path, version }];
      }),
  );
  const nativeScript = `cd ${repoHint}/apps/server 2>/dev/null || cd ~/code/cairn/apps/server 2>/dev/null || cd ~/Code/AgentProjects/cairn/apps/server; node -e "const db=require(\\"better-sqlite3\\")(\\":memory:\\");db.exec(\\"create table x(a)\\");const sharp=require(\\"sharp\\");console.log(\\"native-ok\\",typeof sharp)"`;
  const nativeOutput = ssh(host, nativeScript);
  return {
    host,
    repoHint,
    versions,
    nativeAddons: {
      ok: nativeOutput.includes('native-ok'),
      output: nativeOutput.trim().split('\n').slice(-2),
    },
  };
}

const targets = [
  ['macmini', '~/code/cairn'],
  ['macbook', '~/Code/AgentProjects/cairn'],
];
const rows = [];
for (const [host, repo] of targets)
  rows.push(await step(`remote-host-${host}`, () => probe(host, repo), 45_000));
const { file } = writeArtifact('remote-hosts', { rows });
console.log(
  JSON.stringify(
    { file, ok: rows.every((row) => row.ok && row.result.nativeAddons.ok), rows },
    null,
    2,
  ),
);
process.exitCode = rows.every((row) => row.ok && row.result.nativeAddons.ok) ? 0 : 1;
