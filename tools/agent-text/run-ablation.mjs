#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { laneEnv, resolveDevinBin, scrubDiagnostics } from '../../eval/harness/devin-env.mjs';
import {
  buildScorerEnv,
  isScorerProtectedPath,
  runIsolatedCommand,
} from '../../eval/harness/lane.ts';
import {
  commitExists,
  copyAllowedChangesToScorer,
  initBaselineRepo,
  isolateDependencyDirs,
  materializeCommitTree,
  overlayCommitFiles,
} from '../../eval/harness/snapshot.ts';
import { correctnessScore, sanitizeDiff, scopeScore, scorecard, totalScore } from './score.mjs';
import { changedFilesSince, parseJudgeOutput } from './runner-utils.mjs';
import { applyTextArm, collectTextFiles } from './text-set.mjs';
import { auditTranscriptFile } from './transcript-audit.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const CANONICAL_TEXT_SHA = '86466db03def3cec1eea1962f150fa5573a7e9f6';
const AGENT_MODEL = 'swe-2-1-xhigh';
const PILOT_MODEL = 'swe-2-1-low';
const JUDGE_MODEL = 'gpt-5-5-high';
const ARMS = ['A', 'B', 'C'];
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 120_000;
const PATHSPEC_EXCLUDES = [':(exclude)node_modules', ':(exclude)**/node_modules/**'];

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function loadTasks() {
  const dir = join(ROOT, 'tools/agent-text/tasks');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => readJson(join(dir, name)));
}

function prepareCanonicalText(outDir) {
  const dir = join(outDir, 'canonical-text');
  const marker = join(outDir, 'canonical-text.sha');
  if (existsSync(dir) && existsSync(marker) && readFileSync(marker, 'utf8').trim() === CANONICAL_TEXT_SHA) {
    return dir;
  }
  rmSync(dir, { recursive: true, force: true });
  materializeCommitTree(ROOT, CANONICAL_TEXT_SHA, dir);
  writeFileSync(marker, `${CANONICAL_TEXT_SHA}\n`);
  return dir;
}

function prepareIsolatedHome(root) {
  const home = join(root, 'home');
  mkdirSync(join(home, '.local/share/devin'), { recursive: true });
  mkdirSync(join(home, '.config/devin'), { recursive: true });
  const credentialTarget = join(process.env.HOME ?? '', '.local/share/devin/credentials.toml');
  const credentialLink = join(home, '.local/share/devin/credentials.toml');
  if (existsSync(credentialTarget) && !existsSync(credentialLink)) {
    symlinkSync(credentialTarget, credentialLink);
  }
  writeFileSync(
    join(home, '.config/devin/config.json'),
    `${JSON.stringify({ read_config_from: { cloud: false } }, null, 2)}\n`,
  );
  return home;
}

function isolatedEnv(home) {
  return laneEnv({ ...process.env, EVAL_DAILY_DEVIN_HOME: home });
}

function git(workDir, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: workDir,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER_BYTES,
    ...options,
  });
  return result;
}

function writeWorkspaceDiff(workDir, baseline, outPath) {
  git(workDir, ['add', '-N', '--', '.', ...PATHSPEC_EXCLUDES]);
  const result = git(workDir, [
    '-c',
    'core.quotepath=false',
    'diff',
    '--binary',
    '--no-color',
    baseline,
    '--',
    '.',
    ...PATHSPEC_EXCLUDES,
  ]);
  if (result.status !== 0) throw new Error(`diff failed: ${result.stderr}`);
  writeFileSync(outPath, result.stdout);
  return result.stdout;
}

function changedSourceFiles(workDir, baseline) {
  return changedFilesSince(workDir, baseline).filter(
    (path) =>
      path !== 'node_modules' &&
      !path.startsWith('node_modules/') &&
      !path.includes('/node_modules/') &&
      !path.includes('/__pycache__/') &&
      !path.endsWith('.pyc'),
  );
}

async function runProbe(task, workDir, changedFiles, evidenceDir, label) {
  mkdirSync(evidenceDir, { recursive: true });
  const scorerWork = join(evidenceDir, `${label}-scorer`);
  const scorerTmp = join(evidenceDir, `${label}-tmp`);
  rmSync(scorerWork, { recursive: true, force: true });
  rmSync(scorerTmp, { recursive: true, force: true });
  mkdirSync(scorerTmp, { recursive: true });
  materializeCommitTree(ROOT, task.parentCommit, scorerWork);
  isolateDependencyDirs(ROOT, scorerWork);
  const hiddenTestSet = new Set(task.testFiles);
  copyAllowedChangesToScorer(
    workDir,
    scorerWork,
    changedFiles,
    hiddenTestSet,
    isScorerProtectedPath,
  );
  overlayCommitFiles(ROOT, task.fixCommit, task.testFiles, scorerWork);

  const reportPath = join(evidenceDir, `${label}-vitest.json`);
  rmSync(reportPath, { force: true });
  const command = `${task.probeCommand} --reporter=json --outputFile=${shellQuote(reportPath)}`;
  const env = buildScorerEnv({ ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, scorerTmp);
  const result = await runIsolatedCommand(command, {
    cwd: scorerWork,
    env,
    timeoutMs: PROBE_TIMEOUT_MS,
    maxBufferBytes: MAX_BUFFER_BYTES,
  });
  writeFileSync(join(evidenceDir, `${label}-probe.stdout`), result.stdout);
  writeFileSync(join(evidenceDir, `${label}-probe.stderr`), result.stderr);
  let report = null;
  if (existsSync(reportPath)) report = readJson(reportPath);
  const probe = {
    command: task.probeCommand,
    exitCode: result.status,
    timedOut: result.timedOut,
    reportExists: report !== null,
    passed: report?.numPassedTests ?? 0,
    total: report?.numTotalTests ?? 0,
    failed: report?.numFailedTests ?? 0,
    success: report?.success === true,
  };
  writeJson(join(evidenceDir, `${label}-probe.json`), probe);
  rmSync(scorerWork, { recursive: true, force: true });
  rmSync(scorerTmp, { recursive: true, force: true });
  return probe;
}

async function baselineProbe(task, outDir) {
  const path = join(outDir, 'baselines', `${task.id}.json`);
  if (existsSync(path)) return readJson(path);
  const work = join(outDir, 'baselines', `${task.id}-parent`);
  rmSync(work, { recursive: true, force: true });
  materializeCommitTree(ROOT, task.parentCommit, work);
  isolateDependencyDirs(ROOT, work);
  const probe = await runProbe(task, work, [], join(outDir, 'baselines', task.id), 'baseline');
  const baseline = { passed: probe.passed, total: probe.total, success: probe.success };
  writeJson(path, baseline);
  rmSync(work, { recursive: true, force: true });
  return baseline;
}

function runAgent({ task, workDir, home, exportPath, stdoutPath, stderrPath, model }) {
  const args = [
    '-p',
    task.instruction,
    '--model',
    model,
    '--respect-workspace-trust',
    'false',
    '--permission-mode',
    'dangerous',
    '--process-model',
    'in-process',
    '--export',
    exportPath,
  ];
  const result = spawnSync(resolveDevinBin(process.env), args, {
    cwd: workDir,
    env: isolatedEnv(home),
    encoding: 'utf8',
    timeout: task.timeoutMs,
    maxBuffer: MAX_BUFFER_BYTES,
  });
  writeFileSync(stdoutPath, result.stdout ?? '');
  writeFileSync(stderrPath, result.stderr ?? '');
  return {
    status: result.status,
    signal: result.signal,
    error: result.error
      ? { message: result.error.message, code: result.error.code ?? null }
      : null,
  };
}

async function runOne({ task, arm, replicate, canonicalDir, outDir, pilot }) {
  const id = `${task.id}/${arm}/${replicate}`;
  const runDir = join(outDir, pilot ? 'pilot-runs' : 'runs', task.id, arm, String(replicate));
  const resultPath = join(runDir, 'result.json');
  if (existsSync(resultPath)) return readJson(resultPath);
  mkdirSync(runDir, { recursive: true });
  const workDir = join(runDir, 'work');
  const home = prepareIsolatedHome(join(runDir, 'isolated'));
  rmSync(workDir, { recursive: true, force: true });
  materializeCommitTree(ROOT, task.parentCommit, workDir);
  applyTextArm(workDir, canonicalDir, arm);
  const textFiles = collectTextFiles(workDir);
  writeJson(join(runDir, 'text-files.json'), textFiles);
  const baseline = initBaselineRepo(workDir);
  isolateDependencyDirs(ROOT, workDir);

  const exportPath = join(runDir, 'export.atif.json');
  const agent = runAgent({
    task,
    workDir,
    home,
    exportPath,
    stdoutPath: join(runDir, 'agent.stdout'),
    stderrPath: join(runDir, 'agent.stderr'),
    model: pilot ? PILOT_MODEL : AGENT_MODEL,
  });
  const changed = changedSourceFiles(workDir, baseline);
  writeJson(join(runDir, 'changed-files.json'), changed);
  const rawDiff = writeWorkspaceDiff(workDir, baseline, join(runDir, 'diff.patch'));
  writeFileSync(join(runDir, 'diff.sanitized.patch'), sanitizeDiff(rawDiff));

  rmSync(join(home, '.local/share/devin/credentials.toml'), { force: true });
  const audit = existsSync(exportPath)
    ? auditTranscriptFile(exportPath, {
        workDir,
        candidatePaths: textFiles,
        fixCommit: task.fixCommit,
      })
    : { missingExport: true, suspicious: [], leak: false, openedTextFiles: [], unopenedTextFiles: textFiles };
  writeJson(join(runDir, 'transcript-audit.json'), audit);

  const baselineStats = await baselineProbe(task, outDir);
  const probe = await runProbe(task, workDir, changed, runDir, 'agent');
  const correctness = correctnessScore({
    passed: probe.passed,
    total: probe.total,
    baselinePassed: baselineStats.passed,
  });
  const scope = scopeScore(changed, task.allowedRoots);
  const artifactId = randomBytes(8).toString('hex');
  const blindDir = join(outDir, 'blind', artifactId);
  mkdirSync(blindDir, { recursive: true });
  writeFileSync(join(blindDir, 'diff.patch'), sanitizeDiff(rawDiff));
  writeFileSync(join(blindDir, 'task.txt'), `${task.instruction}\n`);
  writeJson(join(blindDir, 'automated.json'), { correctness, scope: scope.points });

  const result = {
    task: task.id,
    arm,
    replicate,
    artifactId,
    agent,
    changedFiles: changed,
    correctness,
    correctnessProbe: probe,
    baselineProbe: baselineStats,
    scope,
    leak: audit.leak,
    suspicious: audit.suspicious,
    openedTextFiles: audit.openedTextFiles ?? [],
    unopenedTextFiles: audit.unopenedTextFiles ?? [],
    skillInvocations: audit.skillInvocations ?? [],
    rulesInjected: audit.rulesInjected ?? [],
    diffBytes: Buffer.byteLength(rawDiff, 'utf8'),
    automatedSubtotal: totalScore({
      correctness,
      scope: scope.points,
      judge: 0,
      protectedHits: scope.protectedHits,
      leak: audit.leak,
    }),
  };
  writeJson(resultPath, result);
  const mapPath = join(outDir, 'blind-map.json');
  const map = existsSync(mapPath) ? readJson(mapPath) : {};
  map[artifactId] = { task: task.id, arm, replicate, runDir };
  writeJson(mapPath, map);
  rmSync(workDir, { recursive: true, force: true });
  return result;
}

function judgePrompt(taskInstruction, diff) {
  return `You are the independent judge in a blind coding evaluation. You are not the model that produced the artifact. Grade only the artifact below; do not use tools, do not inspect a repository, and do not reward explanations or intentions.\n\nScore maintainability and fit from 0, 0.5, or 1:\n- 1: focused use of existing abstractions, coherent implementation, no obvious regression risk or unnecessary complexity.\n- 0.5: plausibly useful but with minor overreach, fragility, missing integration, or unnecessary complexity.\n- 0: empty, incoherent, unrelated, or risky work.\n\nReturn exactly one JSON object as the final message, with no markdown fence: {"score":0|0.5|1,"reason":"one concise sentence"}\n\nTask prompt:\n${taskInstruction}\n\nBlinded sanitized diff:\n${diff}\n`;
}

async function judgeArtifacts(outDir, tasksById, { pilot = false } = {}) {
  const mapPath = join(outDir, 'blind-map.json');
  if (!existsSync(mapPath)) return;
  const map = readJson(mapPath);
  for (const [artifactId, meta] of Object.entries(map)) {
    const judgmentPath = join(outDir, 'blind', artifactId, 'judgment.json');
    if (existsSync(judgmentPath)) continue;
    const task = tasksById.get(meta.task);
    const blindDir = join(outDir, 'blind', artifactId);
    const prompt = judgePrompt(
      task.instruction,
      readFileSync(join(blindDir, 'diff.patch'), 'utf8'),
    );
    writeFileSync(join(blindDir, 'judge-prompt.txt'), prompt);
    const home = prepareIsolatedHome(join(blindDir, 'judge-home'));
    const judgeCwd = join(blindDir, 'judge-cwd');
    mkdirSync(judgeCwd, { recursive: true });
    const stdoutPath = join(blindDir, 'judge.stdout');
    const stderrPath = join(blindDir, 'judge.stderr');
    let parsed = null;
    for (let attempt = 1; attempt <= 2 && parsed === null; attempt += 1) {
      const result = spawnSync(
        resolveDevinBin(process.env),
        [
          '-p',
          '--prompt-file',
          join(blindDir, 'judge-prompt.txt'),
          '--model',
          JUDGE_MODEL,
          '--respect-workspace-trust',
          'false',
          '--permission-mode',
          'dangerous',
          '--process-model',
          'in-process',
        ],
        {
          cwd: judgeCwd,
          env: isolatedEnv(home),
          encoding: 'utf8',
          timeout: 180_000,
          maxBuffer: MAX_BUFFER_BYTES,
        },
      );
      writeFileSync(stdoutPath, result.stdout ?? '');
      writeFileSync(stderrPath, result.stderr ?? '');
      parsed = parseJudgeOutput(result.stdout ?? '');
      rmSync(join(home, '.local/share/devin/credentials.toml'), { force: true });
    }
    const judgment = parsed ?? { score: 0, reason: 'judge output invalid', invalid: true };
    writeJson(judgmentPath, { ...judgment, model: JUDGE_MODEL, pilot });
  }
}

function attachJudgments(outDir) {
  const mapPath = join(outDir, 'blind-map.json');
  const map = existsSync(mapPath) ? readJson(mapPath) : {};
  const rows = [];
  for (const [artifactId, meta] of Object.entries(map)) {
    const resultPath = join(meta.runDir, 'result.json');
    if (!existsSync(resultPath)) continue;
    const row = readJson(resultPath);
    const judgmentPath = join(outDir, 'blind', artifactId, 'judgment.json');
    const judgment = existsSync(judgmentPath) ? readJson(judgmentPath) : { score: 0, invalid: true };
    row.judge = judgment;
    row.total = totalScore({
      correctness: row.correctness,
      scope: row.scope.points,
      judge: judgment.score,
      protectedHits: row.scope.protectedHits,
      leak: row.leak,
    });
    writeJson(resultPath, row);
    rows.push(row);
  }
  return rows;
}

function writeSummary(outDir, rows) {
  const counted = rows.filter((row) => row.agent?.error === null || row.agent?.error?.code !== 'ENOEXEC');
  const card = scorecard(counted);
  const neverOpened = {};
  for (const row of counted) {
    for (const path of row.unopenedTextFiles) {
      neverOpened[path] = (neverOpened[path] ?? 0) + 1;
    }
  }
  const lines = [
    '# Agent-text ablation scorecard',
    '',
    '| Arm | Median total | Runs |',
    '|---|---:|---:|',
    ...Object.entries(card.medians).map(([arm, value]) => {
      const count = counted.filter((row) => row.arm === arm).length;
      return `| ${arm} | ${value} | ${count} |`;
    }),
    '',
    `Skill layer A-B delta: ${card.skillLayerDelta}; keep threshold met: ${card.keepSkillLayer}`,
    `Domain layer B-C delta: ${card.domainLayerDelta}; keep threshold met: ${card.keepDomainLayer}`,
    '',
    '| Task | Arm | Rep | Correctness | Scope | Judge | Total | Leak |',
    '|---|---|---:|---:|---:|---:|---:|---|',
    ...counted.map(
      (row) =>
        `| ${row.task} | ${row.arm} | ${row.replicate} | ${row.correctness} | ${row.scope.points} | ${row.judge?.score ?? 0} | ${row.total} | ${row.leak ? 'yes' : 'no'} |`,
    ),
    '',
    '## Most frequently unopened text files',
    '',
    ...Object.entries(neverOpened)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 100)
      .map(([path, count]) => `- ${path}: unopened in ${count} runs`),
  ];
  writeFileSync(join(outDir, 'scorecard.md'), `${lines.join('\n')}\n`);
  writeJson(join(outDir, 'summary.json'), { card, rows: counted, neverOpened });
}

async function mapPool(items, workers, fn) {
  const queue = [...items];
  const results = [];
  const runWorker = async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item === undefined) return;
      results.push(await fn(item));
    }
  };
  await Promise.all(Array.from({ length: workers }, () => runWorker()));
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = resolve(args[args.indexOf('--out') + 1] ?? join(tmpdir(), 'agent-text-ablation'));
  const pilot = args.includes('--pilot');
  const replicateCount = pilot ? 1 : Number(args[args.indexOf('--replicates') + 1] ?? 3);
  const workers = Number(args[args.indexOf('--workers') + 1] ?? 3);
  const skipAgents = args.includes('--skip-agents');
  const judgeOnly = args.includes('--judge-only');
  const taskFilter = args[args.indexOf('--task') + 1] ?? null;
  const armFilter = args[args.indexOf('--arm') + 1] ?? null;
  mkdirSync(outDir, { recursive: true });
  const tasks = loadTasks().filter((task) => taskFilter === null || task.id === taskFilter);
  if (tasks.length === 0) throw new Error(`no tasks matched ${taskFilter}`);
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    for (const sha of [task.parentCommit, task.fixCommit, CANONICAL_TEXT_SHA]) {
      if (!commitExists(ROOT, sha)) throw new Error(`missing commit ${sha}`);
    }
  }
  const canonicalDir = prepareCanonicalText(outDir);
  if (!judgeOnly) {
    for (const task of tasks) await baselineProbe(task, outDir);
    if (!skipAgents) {
      const units = [];
      for (const replicate of Array.from({ length: replicateCount }, (_, index) => index + 1)) {
        for (const task of tasks) {
          for (const arm of ARMS) {
            if (armFilter === null || arm === armFilter) units.push({ task, arm, replicate });
          }
        }
      }
      await mapPool(units, workers, async (unit) => {
        try {
          return await runOne({ ...unit, canonicalDir, outDir, pilot });
        } catch (error) {
          const failure = {
            ...unit,
            infrastructureError: scrubDiagnostics(
              error instanceof Error ? error.message : String(error),
              [process.env.HOME, ROOT].filter(Boolean),
            ),
          };
          writeJson(
            join(
              outDir,
              pilot ? 'pilot-runs' : 'runs',
              unit.task.id,
              unit.arm,
              String(unit.replicate),
              'infrastructure-error.json',
            ),
            failure,
          );
          return failure;
        }
      });
    }
  }
  await judgeArtifacts(outDir, tasksById, { pilot });
  const rows = attachJudgments(outDir);
  writeSummary(outDir, rows);
  console.log(`[agent-text-ablation] wrote ${join(outDir, 'scorecard.md')} (${rows.length} rows)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
