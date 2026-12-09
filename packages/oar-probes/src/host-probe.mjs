import { commandInfo, step, writeArtifact } from './common.mjs';

const steps = [];

steps.push(
  await step('runtime-binaries', () => ({
    claude: commandInfo('claude'),
    devin: commandInfo('devin'),
    pi: commandInfo('pi'),
    antigravity: commandInfo('antigravity'),
    agy: commandInfo('agy'),
    rex: commandInfo('rex'),
    git: commandInfo('git'),
  })),
);

steps.push(
  await step(
    'native-addons',
    async () => {
      const sqlite = await import('better-sqlite3');
      const db = new sqlite.default(':memory:');
      db.exec('create table probe (id integer primary key, value text)');
      db.prepare('insert into probe (value) values (?)').run('ok');
      const row = db.prepare('select value from probe where id = 1').get();
      db.close();
      const sharp = (await import('sharp')).default;
      const image = await sharp({
        create: { width: 1, height: 1, channels: 3, background: '#000000' },
      })
        .png()
        .toBuffer();
      const meta = await sharp(image).metadata();
      return {
        betterSqlite3: { loaded: true, roundTrip: row?.value === 'ok' },
        sharp: { loaded: true, pngRoundTrip: meta.format === 'png' && meta.width === 1 },
      };
    },
    20_000,
  ),
);

steps.push(
  await step('node-baseline', () => ({
    version: process.version,
    majorAtLeast24: Number(process.versions.node.split('.')[0]) >= 24,
    execPath: process.execPath,
  })),
);

const { file } = writeArtifact('host', { steps });
console.log(
  JSON.stringify(
    {
      file,
      ok: steps.every((item) => item.ok),
      steps: steps.map(({ name, ok, durationMs }) => ({ name, ok, durationMs })),
    },
    null,
    2,
  ),
);
process.exitCode = steps.every((item) => item.ok) ? 0 : 1;
