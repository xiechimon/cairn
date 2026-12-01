import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const SAMPLE_MS = 200;
const APPLY_TIMEOUT_MS = 240_000;
const QUIT_TIMEOUT_MS = 60_000;
const HEALTHY_TIMEOUT_MS = 150_000;

const [oldAppArg, nextAppArg, evidenceArg] = process.argv.slice(2);
if (oldAppArg === undefined || nextAppArg === undefined || evidenceArg === undefined) {
  console.error(
    'usage: node scripts/update-relaunch-mac.mjs <old Cairn.app> <next Cairn.app> <evidence dir>',
  );
  process.exit(2);
}
if (process.env.CAIRN_SMOKE_ISOLATED_SESSION !== '1') {
  console.error(
    'the update relaunch check launches apps through LaunchServices; it needs an isolated session (CAIRN_SMOKE_ISOLATED_SESSION=1)',
  );
  process.exit(2);
}

const bundleVersion = (bundle) =>
  execFileSync(
    '/usr/libexec/PlistBuddy',
    ['-c', 'Print :CFBundleShortVersionString', join(bundle, 'Contents', 'Info.plist')],
    { encoding: 'utf8' },
  ).trim();

const evidence = resolve(evidenceArg);
mkdirSync(evidence, { recursive: true });
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-update-relaunch-')));
const applications = join(root, 'Applications');
const bundle = join(applications, 'Cairn.app');
const mainExecutable = join(bundle, 'Contents', 'MacOS', 'Cairn');
const userData = join(root, 'userData');
const updateLog = join(userData, 'logs', 'update.log');
mkdirSync(applications, { recursive: true });
mkdirSync(join(userData, 'home'), { recursive: true });
execFileSync('/usr/bin/ditto', [resolve(oldAppArg), bundle]);

const oldVersion = bundleVersion(bundle);
const nextVersion = bundleVersion(resolve(nextAppArg));
if (oldVersion === nextVersion) {
  console.error(`both apps are version ${oldVersion}; the next app must be newer`);
  process.exit(2);
}
const zipName = `Cairn-${nextVersion}.zip`;
const zipPath = join(root, zipName);
execFileSync('/usr/bin/ditto', [
  '-c',
  '-k',
  '--sequesterRsrc',
  '--keepParent',
  resolve(nextAppArg),
  zipPath,
]);
const zipSize = statSync(zipPath).size;
const zipSha256 = createHash('sha256').update(readFileSync(zipPath)).digest('hex');

let zipHits = 0;
const feed = createServer((req, res) => {
  const pathname = (req.url ?? '/').split('?')[0];
  if (pathname === '/latest/download/desktop-latest.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: nextVersion,
        files: { [process.arch]: { name: zipName, size: zipSize, sha256: zipSha256 } },
      }),
    );
    return;
  }
  if (pathname === `/download/desktop-v${nextVersion}/${zipName}`) {
    zipHits += 1;
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(zipSize) });
    createReadStream(zipPath).pipe(res);
    return;
  }
  res.writeHead(404).end();
});
await new Promise((done) => feed.listen(0, '127.0.0.1', done));
const feedOrigin = `http://127.0.0.1:${feed.address().port}`;

writeFileSync(
  join(userData, 'home', 'host-update-request.json'),
  `${JSON.stringify({ id: 'update-relaunch-check', requestedVersion: nextVersion, requestedAt: Date.now() })}\n`,
);

const started = Date.now();
const timeline = [];
const note = (line) => {
  const stamped = `+${((Date.now() - started) / 1000).toFixed(1)}s ${line}`;
  timeline.push(stamped);
  console.log(stamped);
};

function processes() {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,command='], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const rows = new Map();
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const command = match[5];
    if (!command.includes(applications) && !command.includes('cairn-restart')) continue;
    rows.set(match[1], { ppid: match[2], pgid: match[3], stat: match[4], command });
  }
  return rows;
}

let seen = new Map();
const mainPids = () =>
  [...seen]
    .filter(
      ([, row]) => row.command.startsWith(`${mainExecutable} `) || row.command === mainExecutable,
    )
    .map(([pid]) => pid);
function sample() {
  const now = processes();
  for (const [pid, row] of now) {
    if (!seen.has(pid)) {
      note(
        `start pid=${pid} ppid=${row.ppid} pgid=${row.pgid} ${row.command.replace(applications, '<apps>').slice(0, 220)}`,
      );
    }
  }
  for (const [pid, row] of seen) {
    if (!now.has(pid))
      note(`gone pid=${pid} ${row.command.replace(applications, '<apps>').slice(0, 120)}`);
  }
  seen = now;
}

const readText = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    sample();
    await delay(SAMPLE_MS);
  }
})();

async function until(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await delay(SAMPLE_MS);
  }
  return condition();
}

let failure = null;
try {
  execFileSync('/usr/bin/open', [
    '-n',
    '-g',
    '--env',
    `CAIRN_UPDATE_FEED_URL=${feedOrigin}`,
    '-a',
    bundle,
    '--args',
    `--user-data-dir=${userData}`,
  ]);
  note(`opened ${oldVersion} through LaunchServices; feed offers ${nextVersion}`);
  if (!(await until(() => mainPids().length > 0, 60_000)))
    throw new Error(`${oldVersion} never started`);
  const firstPid = mainPids()[0];
  note(`${oldVersion} runs as pid ${firstPid}`);
  if (
    !(await until(() => readText(updateLog).includes(`applying ${nextVersion}`), APPLY_TIMEOUT_MS))
  ) {
    throw new Error(`${oldVersion} never applied ${nextVersion} (zip downloads: ${zipHits})`);
  }
  note(`update.log: applying ${nextVersion}`);
  if (!(await until(() => !seen.has(firstPid), QUIT_TIMEOUT_MS))) {
    throw new Error(`${oldVersion} (pid ${firstPid}) did not quit to apply the update`);
  }
  note(`${oldVersion} quit`);
  const healthy = `${nextVersion} started and stayed healthy`;
  if (!(await until(() => readText(updateLog).includes(healthy), HEALTHY_TIMEOUT_MS))) {
    throw new Error(
      `the app did not come back as ${nextVersion} after the update: no "${healthy}" in update.log; running main pids: ${mainPids().join(',') || 'none'}`,
    );
  }
  note(`update.log: ${healthy}`);
  const handedOff = 'relaunch handed to LaunchServices';
  if (!readText(updateLog).includes(handedOff)) {
    throw new Error(`update.log does not say how the relaunch went: no "${handedOff}"`);
  }
  if (bundleVersion(bundle) !== nextVersion)
    throw new Error(`the bundle is not ${nextVersion} on disk`);
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
} finally {
  sampling = false;
  await sampler;
  const reports = join(homedir(), 'Library', 'Logs', 'DiagnosticReports');
  const crashes = existsSync(reports)
    ? readdirSync(reports).filter((name) => /^Cairn/i.test(name))
    : [];
  const summary = [
    `old=${oldVersion} next=${nextVersion} zipDownloads=${zipHits}`,
    `verdict: ${failure === null ? 'PASS' : `FAIL ${failure}`}`,
    '--- timeline',
    ...timeline,
    '--- update.log',
    readText(updateLog).trimEnd(),
    '--- crash reports',
    ...crashes,
    '--- main.log tail',
    readText(join(userData, 'logs', 'main.log'))
      .split('\n')
      .slice(-80)
      .join('\n'),
  ].join('\n');
  writeFileSync(join(evidence, 'update-relaunch.txt'), `${summary}\n`);
  console.log(summary);
  for (const pid of [...processes().keys()]) {
    try {
      process.kill(Number(pid), 'SIGKILL');
    } catch {}
  }
  feed.closeAllConnections();
  feed.close();
}
process.exit(failure === null ? 0 : 1);
