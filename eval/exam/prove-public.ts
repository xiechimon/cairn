import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerBinary } from '../harness/exam-images.js';
import { type PublicSubset, publicSubset } from '../harness/public-subset.js';

// Proves the public subset inside the upstream evaluator images: the untouched
// parent must fail the upstream grader and the gold patch or solution must
// pass it. Images are pulled one at a time on the mini; the subset file keeps
// each image digest and both exit codes. Nothing here calls a model.

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function docker(args: string[], timeoutMs = 5_400_000): { status: number; output: string } {
  try {
    const output = execFileSync(dockerBinary(), args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: 128 * 1024 * 1024,
    });
    return { status: 0, output };
  } catch (error) {
    const failure = error as {
      status?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      status: failure.status ?? 1,
      output: `${failure.stdout ?? ''}${failure.stderr ?? ''}${failure.message ?? ''}`,
    };
  }
}

function pull(ref: string): string {
  docker(['pull', '--platform', 'linux/amd64', ref]);
  return docker(['image', 'inspect', '--format', '{{.Id}}', ref]).output.trim();
}

const FAILURE_LINE = /(?:^|\n)(?:FAILED|ERROR|FAIL:)\s/m;

function proofOf(instance: PublicSubset['sweBench']['instances'][number]): {
  parentExit: number;
  oracleExit: number;
} {
  const dir = mkdtempSync(join(tmpdir(), 'swe-proof-'));
  try {
    writeFileSync(join(dir, 'gold.patch'), instance.patch);
    writeFileSync(join(dir, 'eval.sh'), instance.evalScript);
    const run = (oracle: boolean): { status: number; output: string } =>
      docker([
        'run',
        '--rm',
        '--platform',
        'linux/amd64',
        '--network',
        'none',
        '--memory',
        '4g',
        '-v',
        `${dir}:/tmp/grader`,
        '--entrypoint',
        'bash',
        instance.imageRef,
        '-c',
        [
          `cd /testbed`,
          `git checkout -f ${instance.baseCommit}`,
          ...(oracle ? [`git apply --whitespace=nowarn /tmp/grader/gold.patch`] : []),
          `bash /tmp/grader/eval.sh`,
        ].join(' && '),
      ]);
    const parent = run(false);
    const oracle = run(true);
    const parentFailed = parent.status !== 0 || FAILURE_LINE.test(parent.output);
    const oracleFailed = oracle.status !== 0 || FAILURE_LINE.test(oracle.output);
    return {
      parentExit: parentFailed ? (parent.status === 0 ? 1 : parent.status) : 0,
      oracleExit: oracleFailed ? (oracle.status === 0 ? 1 : oracle.status) : 0,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function proofOfTask(task: PublicSubset['terminalBench']['tasks'][number]): {
  parentExit: number;
  oracleExit: number;
} {
  const dir = mkdtempSync(join(tmpdir(), 'tb-proof-'));
  try {
    for (const [path, content] of Object.entries(task.files)) {
      const target = join(dir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    writeFileSync(join(dir, 'tests', 'solve.sh'), task.solveScript);
    const run = (oracle: boolean): number => {
      const res = docker([
        'run',
        '--rm',
        '--platform',
        'linux/amd64',
        '--memory',
        '2g',
        '-v',
        `${join(dir, 'tests')}:/tests`,
        '--entrypoint',
        'bash',
        task.imageRef,
        '-c',
        [
          'mkdir -p /logs/verifier',
          ...(oracle ? [`bash /tests/solve.sh || true`] : []),
          `bash /tests/test.sh || true`,
          'cat /logs/verifier/reward.txt 2>/dev/null',
        ].join('\n'),
      ]);
      return res.output.trim().split('\n').at(-1) === '1' ? 0 : 1;
    };
    return { parentExit: run(false), oracleExit: run(true) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const path = resolve(arg(argv, 'subset') ?? 'eval/exam/public-subset.json');
  const out = resolve(arg(argv, 'out') ?? path);
  const only = arg(argv, 'only');
  const sweOnly = argv.includes('--swe');
  const subset = publicSubset.parse(JSON.parse(readFileSync(path, 'utf8')));
  const verifiedAt = new Date().toISOString();
  for (const instance of subset.sweBench.instances) {
    if (only !== undefined && only !== instance.id) continue;
    if (instance.proof.oracleExit === 0 && instance.proof.parentExit !== 0) continue;
    instance.imageDigest = pull(instance.imageRef);
    const proof = proofOf(instance);
    instance.proof = { verifiedAt, ...proof };
    console.log(
      `${proof.parentExit !== 0 && proof.oracleExit === 0 ? 'OK' : 'BAD'} ${instance.id} parent=${proof.parentExit} oracle=${proof.oracleExit}`,
    );
    writeFileSync(out, `${JSON.stringify(subset, null, 1)}\n`);
    docker(['rmi', '--force', instance.imageRef]);
  }
  for (const task of subset.terminalBench.tasks) {
    if (sweOnly) break;
    if (only !== undefined && only !== task.id) continue;
    if (task.proof.oracleExit === 0 && task.proof.parentExit !== 0) continue;
    task.imageDigest = pull(task.imageRef);
    const proof = proofOfTask(task);
    task.proof = { verifiedAt, ...proof };
    console.log(
      `${proof.parentExit !== 0 && proof.oracleExit === 0 ? 'OK' : 'BAD'} ${task.id} parent=${proof.parentExit} oracle=${proof.oracleExit}`,
    );
    writeFileSync(out, `${JSON.stringify(subset, null, 1)}\n`);
    docker(['rmi', '--force', task.imageRef]);
  }
}
