import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { scanText } from './prod-token-usage-gate.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const TOKEN_FILE = '~/.cairn' + '-server/token';
const RELATIVE_TOKEN_FILE = '.' + 'cairn-server/token';
const GATE = join(import.meta.dirname, 'prod-token-usage-gate.mjs');
const tempDirs = [];

function makeTempDir(prefix = 'prod-token-gate-') {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

test('flags the real ssh cat and bearer extraction shapes from the leak report', () => {
  const red = [
    `ssh -o BatchMode=yes macmini 'T=$(cat ${TOKEN_FILE}); for p in /api/machines /api/me; do curl -s -o /tmp/r.json -H "Authorization: Bearer $T" http://127.0.0.1:8787$p; done'`,
    `ssh macmini 'T=$(grep -E "^[A-Z_]*TOKEN=" ${TOKEN_FILE} | head -1 | cut -d= -f2-); curl -s -H "authorization: Bearer $T" http://127.0.0.1:8787/api/remote/pairing-requests'`,
    `ssh macmini 'head -c 4 ${TOKEN_FILE} | wc -c'`,
    `ssh macmini 'sed -E "s/=.*/=<redacted len>/" ${TOKEN_FILE}'`,
    `在 mini 上用浏览器打开 127.0.0.1:8787 做线上验证时，必须先带上服务端 token（${TOKEN_FILE} 里是 CAIRN_TOKEN=<值>，取等号后的值），并确认 /api/auth/session 返回 204 后再开页面。`,
    `The token file \`${TOKEN_FILE}\` holds a \`XXX_TOKEN=\` line. Parse it with \`grep -E "^[A-Z_]*TOKEN=" | cut -d= -f2-\`; never print it.`,
    `const raw = readFileSync(join(homedir(), '${RELATIVE_TOKEN_FILE}'), 'utf8');\nconst token = /CAIRN_TOKEN=(\\S+)/.exec(raw)?.[1];`,
  ];
  for (const line of red) {
    const findings = scanText(line, 'brief.md');
    assert.equal(findings.length > 0, true, line);
  }
});

test('flags copying the file, variable aliases and programmatic reads', () => {
  assert.equal(scanText(`scp macmini:${TOKEN_FILE} ./token.txt`, 'run.sh').length > 0, true);
  assert.equal(scanText(`TOKEN_FILE=${TOKEN_FILE}\ncat "$TOKEN_FILE"`, 'run.sh').length > 0, true);
  const script = `import { readFileSync } from 'node:fs';\nconst raw = readFileSync(join(homedir(), '${RELATIVE_TOKEN_FILE}'), 'utf8');\nconst token = /CAIRN_TOKEN=(\\S+)/.exec(raw)?.[1];`;
  assert.equal(scanText(script, 'shoot.mjs').length > 0, true);
});

test('flags a markdown instruction that turns the file into a bearer credential', () => {
  const text = `Read \`${TOKEN_FILE}\`, parse the value, and send it as \`Authorization: Bearer <token>\`.`;
  assert.equal(scanText(text, 'docs/ops/checks.md').length > 0, true);
});

test('passes the supported command and negation wording', () => {
  const green = [
    `Never read or print \`${TOKEN_FILE}\`; use \`node scripts/ops/agent-passage.mjs api --target prod GET /api/user/me\` instead.`,
    `Do not cat ${TOKEN_FILE} or paste a session cookie into a script.`,
    `node scripts/ops/agent-passage.mjs browser-session --target prod --out evidence`,
    `The token lives at ${TOKEN_FILE} on the mini; the CLI reads it there.`,
    'cat README.md',
  ];
  for (const line of green) {
    assert.deepEqual(scanText(line, 'docs/ops/checks.md'), [], line);
  }
});

test('the CLI exits red on an old instruction file and green on a supported one', () => {
  const dir = makeTempDir();
  const redFile = join(dir, 'old-brief.md');
  writeFileSync(
    redFile,
    `Production checks: read \`${TOKEN_FILE}\` and send it as \`Authorization: Bearer <value>\`.\n`,
  );
  const red = spawnSync(process.execPath, [GATE, redFile], { encoding: 'utf8' });
  assert.equal(red.status, 1);
  assert.match(red.stderr, /prod-token-usage-gate/);
  assert.match(red.stderr, /agent-passage\.mjs/);

  const greenFile = join(dir, 'new-brief.md');
  writeFileSync(
    greenFile,
    `Never read \`${TOKEN_FILE}\`. Run \`node scripts/ops/agent-passage.mjs api --target prod GET /api/user/me\`.\n`,
  );
  const green = spawnSync(process.execPath, [GATE, greenFile], { encoding: 'utf8' });
  assert.equal(green.status, 0);
  assert.match(green.stdout, /PASS/);
});

test('the repository carries no direct owner-token read', () => {
  const result = spawnSync(process.execPath, [GATE], {
    cwd: join(import.meta.dirname, '..'),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS/);
});
