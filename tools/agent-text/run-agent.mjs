import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { laneEnv, resolveDevinBin } from '../../eval/harness/devin-env.mjs';

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function isolatedEnv(home) {
  return laneEnv({ ...process.env, EVAL_DAILY_DEVIN_HOME: home });
}

export function runAgent({ task, workDir, home, exportPath, stdoutPath, stderrPath, model }) {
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
  return new Promise((resolvePromise) => {
    const child = spawn(resolveDevinBin(process.env), args, {
      cwd: workDir,
      env: isolatedEnv(home),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      if (Buffer.byteLength(stdout, 'utf8') < MAX_BUFFER_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (Buffer.byteLength(stderr, 'utf8') < MAX_BUFFER_BYTES) stderr += chunk.toString('utf8');
    });
    let timedOut = false;
    let settled = false;
    let forceTimer;
    const killGroup = (signal) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {}
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      forceTimer = setTimeout(() => killGroup('SIGKILL'), 1_500);
      forceTimer.unref?.();
    }, task.timeoutMs);
    timeout.unref?.();
    const finish = (status, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      writeFileSync(stdoutPath, stdout);
      writeFileSync(stderrPath, stderr);
      resolvePromise({
        status,
        signal,
        error: timedOut
          ? { message: `devin timed out after ${task.timeoutMs}ms`, code: 'ETIMEDOUT' }
          : error
            ? { message: error.message, code: error.code ?? null }
            : null,
      });
    };
    child.once('error', (error) => finish(null, null, error));
    child.once('close', (status, signal) => finish(status, signal));
  });
}

