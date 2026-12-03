import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createCoordinatorModels } from '../../apps/server/src/coordinator/runtime/models.js';
import { requestSuggestedReplies } from '../../apps/server/src/coordinator/runtime/suggest-replies.js';
import {
  compareReports,
  gradeSuggestReplyTrial,
  loadSuggestRepliesSuite,
  materializeCaseMessages,
  type SuggestRepliesReport,
  type SuggestReplyTrialResult,
  summarizeReport,
} from './grader.js';

interface CliArgs {
  provider: string;
  model: string;
  reps: number;
  casesPath?: string;
  outPath?: string;
  comparePath?: string;
}

function parseCli(argv: string[]): CliArgs {
  const out: CliArgs = {
    provider: process.env.CAIRN_EVAL_PROVIDER ?? 'openai-codex',
    model: process.env.CAIRN_EVAL_MODEL ?? 'gpt-5.6-terra',
    reps: 1,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--provider' && next) {
      out.provider = next;
      i++;
    } else if (arg === '--model' && next) {
      out.model = next;
      i++;
    } else if (arg === '--reps' && next) {
      const parsed = Number(next);
      if (Number.isInteger(parsed) && parsed > 0) out.reps = parsed;
      i++;
    } else if (arg === '--cases' && next) {
      out.casesPath = next;
      i++;
    } else if (arg === '--out' && next) {
      out.outPath = next;
      i++;
    } else if (arg === '--compare' && next) {
      out.comparePath = next;
      i++;
    }
  }
  return out;
}

function resolveApiKey(providerId: string): string {
  const fromEnv = process.env.CAIRN_EVAL_API_KEY ?? process.env.OPENAI_API_KEY;
  if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim();

  if (providerId === 'openai-codex') {
    const codexAuthPath = join(homedir(), '.codex', 'auth.json');
    const parsed = JSON.parse(readFileSync(codexAuthPath, 'utf8')) as {
      tokens?: { access_token?: string };
    };
    const token = parsed.tokens?.access_token;
    if (token && token.trim() !== '') return token.trim();
  }
  throw new Error(`No API key or auth credential found for provider "${providerId}"`);
}

async function runSuite(cli: CliArgs): Promise<{ report: SuggestRepliesReport; exitCode: number }> {
  const suite = loadSuggestRepliesSuite(cli.casesPath ? resolve(cli.casesPath) : undefined);
  const apiKey = resolveApiKey(cli.provider);
  const coordinator = createCoordinatorModels();
  coordinator.useStepProvider({
    kind: 'http',
    providerId: cli.provider,
    models: [{ id: cli.model, name: cli.model }],
  });
  await coordinator.setApiKey(cli.provider, apiKey);

  const trials: SuggestReplyTrialResult[] = [];
  for (const testCase of suite.cases) {
    const messages = materializeCaseMessages(testCase);
    for (let repeatIndex = 0; repeatIndex < cli.reps; repeatIndex++) {
      const started = performance.now();
      let replies: string[] = [];
      let errorMessage: string | undefined;
      try {
        const res = await requestSuggestedReplies(
          coordinator.models,
          { provider: cli.provider, modelId: cli.model },
          messages,
        );
        if (res === null) {
          errorMessage = 'requestSuggestedReplies returned null';
        } else {
          replies = res.replies;
        }
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
      }
      const latencyMs = Math.round(performance.now() - started);
      const graded = gradeSuggestReplyTrial(
        testCase,
        {
          caseId: testCase.id,
          repeatIndex,
          provider: cli.provider,
          model: cli.model,
          latencyMs,
          replies,
          ...(errorMessage !== undefined ? { errorMessage } : {}),
        },
        { deadlineMs: suite.deadlineMs, maxReplyChars: suite.maxReplyChars },
      );
      trials.push(graded);
      const status = graded.passed ? 'PASS' : 'FAIL';
      const detail = graded.failures.length > 0 ? ` [${graded.failures.join('; ')}]` : '';
      console.log(
        `[${status}] ${testCase.id}#${repeatIndex + 1} (${latencyMs}ms) ${JSON.stringify(graded.replies)}${detail}`,
      );
    }
  }

  const report: SuggestRepliesReport = {
    suiteVersion: suite.version,
    provider: cli.provider,
    model: cli.model,
    ranAt: new Date().toISOString(),
    summary: summarizeReport(suite, trials),
    trials,
  };

  console.log('\n=== Suggest-Replies Eval Summary ===');
  console.log(JSON.stringify(report.summary, null, 2));

  if (cli.outPath) {
    const resolvedOut = resolve(cli.outPath);
    mkdirSync(dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, JSON.stringify(report, null, 2));
    console.log(`Saved report to ${resolvedOut}`);
  }

  let exitCode = report.summary.passedTrials === report.summary.totalTrials ? 0 : 1;
  if (cli.comparePath) {
    const baseReport = JSON.parse(
      readFileSync(resolve(cli.comparePath), 'utf8'),
    ) as SuggestRepliesReport;
    const diff = compareReports(baseReport, report);
    console.log('\n=== Baseline Comparison ===');
    console.log(JSON.stringify(diff, null, 2));
    if (diff.verdict === 'REGRESSION') exitCode = 1;
  }

  return { report, exitCode };
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPathPath());

function fileURLToPathPath(): string {
  return new URL(import.meta.url).pathname;
}

if (isEntrypoint) {
  const cli = parseCli(process.argv.slice(2));
  const { exitCode } = await runSuite(cli);
  process.exit(exitCode);
}
