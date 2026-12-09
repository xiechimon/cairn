import { execFileSync } from 'node:child_process';
import { step, writeArtifact } from './common.mjs';

function rex(args, timeout = 15_000) {
  return execFileSync('rex', args, { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 });
}

function probeHost(server) {
  const label = `cairn-oar-rex-probe-${Date.now()}`;
  const base = server === 'local' ? [] : ['-S', server];
  let sessionId;
  const panes = {};
  try {
    const created = JSON.parse(
      rex(
        [
          ...base,
          'session',
          'new',
          label,
          '--json',
          '--',
          'sh',
          '-c',
          `echo CONTROL:${server}; exec tail -f /dev/null`,
        ],
        20_000,
      ),
    );
    sessionId = created.session_id;
    const firstBlock = created.initial_windows?.[0]?.block_ids?.[0];
    if (!firstBlock) throw new Error(`missing initial block: ${JSON.stringify(created)}`);
    const split = JSON.parse(
      rex(
        [
          ...base,
          'split',
          '-s',
          sessionId,
          '-b',
          firstBlock,
          '--split=right',
          '--focus=false',
          '--json',
          '--',
          'sh',
          '-c',
          `echo WORKER:${server}; exec tail -f /dev/null`,
        ],
        20_000,
      ),
    );
    const workerBlock = split.block_ids?.[0];
    if (!workerBlock) throw new Error(`missing worker block: ${JSON.stringify(split)}`);
    panes.control = rex(
      [...base, 'capture', '-s', sessionId, '-b', firstBlock, '--trim'],
      10_000,
    ).trim();
    panes.worker = rex(
      [...base, 'capture', '-s', sessionId, '-b', workerBlock, '--trim'],
      10_000,
    ).trim();
    const inspected = JSON.parse(rex([...base, 'session', 'inspect', sessionId, '--json'], 10_000));
    return {
      server,
      sessionId,
      controlPaneObserved: panes.control.includes(`CONTROL:${server}`),
      workerPaneObserved: panes.worker.includes(`WORKER:${server}`),
      panes,
      windowCount: inspected.windows?.length ?? null,
      cleaned: false,
    };
  } finally {
    if (sessionId) {
      try {
        rex([...base, 'session', 'kill', sessionId], 10_000);
      } catch {}
    }
  }
}

const hosts = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const targets = hosts.length ? hosts : ['local', 'ssh://macmini', 'ssh://macbook'];
const rows = [];
for (const target of targets) {
  rows.push(await step(`rex-cockpit-${target}`, () => probeHost(target), 45_000));
}
const { file } = writeArtifact('rex-operator', { rows });
console.log(
  JSON.stringify(
    {
      file,
      ok: rows.every(
        (row) => row.ok && row.result.controlPaneObserved && row.result.workerPaneObserved,
      ),
      rows,
    },
    null,
    2,
  ),
);
process.exitCode = rows.every(
  (row) => row.ok && row.result.controlPaneObserved && row.result.workerPaneObserved,
)
  ? 0
  : 1;
