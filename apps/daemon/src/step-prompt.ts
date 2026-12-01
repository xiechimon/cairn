import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClaimedStep, WorkspaceHookNoteData } from '@cairn/shared';
import {
  appendAnswers,
  appendBlockerHandoff,
  appendConfirmedPlanNote,
  appendDecisionsNote,
  appendPlanLocationNote,
  appendWorkBranchNote,
  buildPlanFirstRoundInstruction,
  buildTaskPromptText,
  CONTINUE_PROMPTS,
  composeTaskPromptWithInstruction,
  conversationBranch,
  isBuildStepKind,
  isIssueSourcedTask,
  MEMORY_VERIFY_NOTE,
  missingSetupCommand,
  PLAN_FILE_NAME,
  parseReviewPromptMeta,
  parseVerifyPromptMeta,
  type ReviewGate,
} from '@cairn/shared';
import {
  applyPolicyAppendix,
  EXPERIMENT_POLICY_ENV,
  type LoadedPolicy,
  loadExperimentPolicy,
} from '@cairn/shared/experiment-policy';

export function buildTaskPrompt(claimed: ClaimedStep): string {
  const todo = claimed.todo;
  if (!todo) return claimed.instruction ?? '';
  const taskText = appendDecisionsNote(
    appendBlockerHandoff(buildTaskPromptText(todo.title, todo.spec, todo), todo.blockerHandoff),
    todo.decisions,
  );
  const instruction = claimed.instruction ?? null;
  if (instruction !== null && instruction.trim() !== '') {
    return composeTaskPromptWithInstruction(taskText, instruction);
  }
  if (claimed.step.kind === 'plan') {
    return composeTaskPromptWithInstruction(taskText, buildPlanFirstRoundInstruction());
  }
  return taskText;
}

export function carriedAnswers(claimed: ClaimedStep): { requestId: string; text: string }[] {
  const carried = new Set(claimed.answerIds ?? []);
  return (claimed.todo?.decisions ?? [])
    .filter((decision) => carried.has(decision.requestId))
    .map((decision) => ({ requestId: decision.requestId, text: decision.answer }));
}

export function resumeMissNote(sessionId: string, claimed: ClaimedStep): string {
  const prior = claimed.session.priorMachineId;
  if (prior !== undefined && prior !== claimed.step.machineId) {
    return `会话 ${sessionId} 在另一台 Runner 上，本机无法续接。已改开新会话，按原任务继续。`;
  }
  return `本机找不到会话 ${sessionId}，无法续接。已改开新会话，按原任务继续。`;
}

function confirmedPlanFile(plansDir: string, convId: string): string | null {
  const planFile = join(plansDir, convId, PLAN_FILE_NAME);
  try {
    if (!existsSync(planFile)) return null;
    return readFileSync(planFile, 'utf8').trim() !== '' ? planFile : null;
  } catch {
    return null;
  }
}

export function freshSessionPrompt(
  claimed: ClaimedStep,
  input: { plansDir: string; convId: string },
): string {
  return degradedFreshPrompt(claimed, input.plansDir, input.convId);
}

export function degradedFreshPrompt(
  claimed: ClaimedStep,
  plansDir: string,
  convId: string,
): string {
  let text = buildTaskPrompt(claimed);
  if (isBuildStepKind(claimed.step.kind)) {
    const planFile = confirmedPlanFile(plansDir, convId);
    if (planFile !== null) text = appendConfirmedPlanNote(text, planFile);
  } else if (claimed.step.kind === 'plan') {
    text = appendPlanLocationNote(text, join(plansDir, convId, PLAN_FILE_NAME));
  }
  if (
    (isBuildStepKind(claimed.step.kind) ||
      claimed.step.kind === 'merge' ||
      (claimed.step.kind === 'verify' &&
        parseVerifyPromptMeta(claimed.instruction ?? null)?.evidence !== 'attachments')) &&
    (claimed.project?.repo ?? null) !== null
  ) {
    text = appendWorkBranchNote(
      text,
      conversationBranch(convId),
      claimed.project?.repo?.baseBranch,
      claimed.project?.repo?.kind === 'hosted',
    );
  }
  return text;
}

export interface TaskMetaForm {
  vocab: readonly { name: string }[];
}

export function composeTaskMetaInstruction(currentTitle: string, meta?: TaskMetaForm): string {
  if (meta === undefined) {
    return `## 任务元信息\n本任务当前标题是占位截断：「${currentTitle}」。正式开工前，先调用一次 \`set_task_meta\` 工具回填标题：\`title\` = 用不超过 50 个字总结任务正文（平文本，无 markdown，覆盖占位标题）。`;
  }
  const tagInstruction =
    meta.vocab.length > 0
      ? `\`tags\` = 从下面的项目标签词表选贴切的类别（可多选，判不出就不传 \`tags\`）：\n${meta.vocab
          .map((t) => `- ${t.name}`)
          .join('\n')}`
      : '本项目当前没有可用标签，不传 `tags`。';
  return `## 任务元信息\n本任务当前标题是占位截断：「${currentTitle}」。正式开工前，先调用一次 \`set_task_meta\` 工具回填元信息：\`title\` = 用不超过 50 个字总结任务正文（平文本，无 markdown，覆盖占位标题）；${tagInstruction}`;
}

export function taskMetaOpts(
  claimed: Pick<ClaimedStep, 'todo' | 'remoteTools'>,
): { taskMeta: { currentTitle: string; meta?: TaskMetaForm } } | undefined {
  const { todo } = claimed;
  if (!todo) return undefined;
  if (!claimed.remoteTools?.some((tool) => tool.name === 'set_task_meta')) return undefined;
  if (todo.meta?.titleFinal === true || isIssueSourcedTask(todo)) return undefined;
  return {
    taskMeta: {
      currentTitle: todo.title,
      ...(todo.meta !== undefined ? { meta: todo.meta } : {}),
    },
  };
}

/**
 * The runner role reads the same validated bundle as the Coordinator and
 * appends its runner text. Without a bundle the base prompt is returned
 * untouched, which is the default the shipped product runs.
 */
export function withRunnerPolicy(
  prompt: string | undefined,
  policy: LoadedPolicy | null = loadRunnerPolicy(),
): string | undefined {
  return applyPolicyAppendix(prompt, policy?.policy.runnerAppendix);
}

function loadRunnerPolicy(): LoadedPolicy | null {
  return loadExperimentPolicy({ role: 'runner' });
}

export function runnerPolicyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[EXPERIMENT_POLICY_ENV]?.trim() ?? '') !== '';
}

export const WORKER_PLAIN_WORDS =
  '## 对用户说话\n写给用户看的话，用平常话说清在做什么、做成了什么：不写任务编号（如 #142）、内部 id 或工具名，也不讲 Cairn 内部怎么运作（子代理、检查点、会话、轮次、步骤）。GitHub 上的 PR 和 issue 编号照常写。';

export function composeWorkerSystemPrompt(
  description: string | null | undefined,
  memories: readonly { title: string; content: string }[] | undefined,
  opts?: {
    taskMeta?: { currentTitle: string; meta?: TaskMetaForm };
    attachments?: boolean;
    decisionGate?: boolean;
    project?: { name: string; instructions?: string | undefined };
  },
): string {
  const parts: string[] = [];
  if (opts?.attachments) {
    parts.push(
      'Attach files with `attach_file {path, caption?}` when the user should see them: a screenshot of the running app, a request/response, a DB row, a run output, or a produced file. Attachment tokens are appended to your assistant output automatically. For any produced deliverable file (HTML, PDF, image, report, data), open and check the artifact itself before reporting it, and attach deliverable files with `attach_file`. When you make a web page or UI mockup for the user to look at, attach it as one self-contained `.html` file (inline CSS and scripts; internet fonts and images are fine) and put `data-od-id="<stable-name>"` on its meaningful elements so the user can comment on them; for a slide deck write `<html data-slides>` with one `<section class="slide">` per slide designed at 1920×1080, and Cairn shows it one slide at a time with paging and full-screen present; Cairn serves and versions that file, so never hand out a dev-server URL instead. When you make a page that compares design proposals for the user to pick from, follow this unless the user asks otherwise: label every question with a visible id even when there is only one (Q1, Q2) and each proposal under it (Q1-A, Q1-B), show the proposals side by side (stacked on a narrow screen), and mark the one you recommend with ★ and a one-line reason. Controls inside a mockup may work as they would in the product; outside the mockups add no control for picking a proposal, because the page cannot save that choice.' +
        (opts?.decisionGate === true
          ? ' When the task requires the user to pick a prototype, direction, or option before implementation, delivering the comparison is not completion: attach it, then call `ask_user` with the visible proposal ids (for example Q1-A, Q1-B, Q1-C) as choices in the same turn. If the question is still unanswered, say which choice you are waiting for and end the turn; do not implement or finish before the user answers.'
          : '') +
        ' When the task does not require that pick, the user replies with the id or comments on an element.',
    );
  }
  if (description) parts.push(description);
  if (opts?.project?.instructions) {
    parts.push(`## 项目说明（${opts.project.name}）\n${opts.project.instructions}`);
  }
  if (memories && memories.length > 0) {
    parts.push(
      `## 记忆\n${MEMORY_VERIFY_NOTE}\n${memories.map((m) => `- ${m.title}：${m.content}`).join('\n')}`,
    );
  }
  if (opts?.taskMeta) {
    parts.push(composeTaskMetaInstruction(opts.taskMeta.currentTitle, opts.taskMeta.meta));
  }
  parts.push(WORKER_PLAIN_WORDS);
  return parts.join('\n\n');
}

const FAILED_SETUP_OUTPUT_MAX_CHARS = 4_000;

export function prependFailedSetupHookContext(
  prompt: string,
  hooks: readonly WorkspaceHookNoteData[],
  redact: (text: string) => string = (text) => text,
): string {
  const failed = hooks.filter((hook) => hook.name === 'setup' && hook.status !== 'ok');
  if (failed.length === 0) return prompt;
  const sections = failed.map((hook) => {
    const missing = missingSetupCommand(hook.output);
    const cleaned = redact(hook.output).trim();
    const excerpt =
      cleaned.length > FAILED_SETUP_OUTPUT_MAX_CHARS
        ? `…\n${cleaned.slice(-FAILED_SETUP_OUTPUT_MAX_CHARS)}`
        : cleaned;
    const header =
      missing !== null
        ? `.agents/setup exited ${hook.exitCode ?? 'unknown'} because command "${missing}" was not found on PATH.`
        : `.agents/setup exited ${hook.exitCode ?? 'unknown'} before the session started.`;
    const guidance =
      missing !== null
        ? `First check whether you can install or enable "${missing}" (for example via corepack enable, npm i -g ${missing}, or a local package manager) and re-run .agents/setup. If it cannot be installed in this environment, explain clearly to the user that "${missing}" is missing and how to install it.`
        : 'First inspect the .agents/setup failure output above, try to install the missing tool and re-run .agents/setup if possible, or explain clearly to the user what is missing.';
    return [
      '[Workspace setup hook failed before the session started]',
      header,
      ...(excerpt !== '' ? ['Output:', excerpt] : []),
      guidance,
    ].join('\n');
  });
  return `${sections.join('\n\n')}\n\n---\n\n${prompt}`;
}

export interface StepPromptPlan {
  isChief: boolean;
  isReview: boolean;
  verifyMeta: ReturnType<typeof parseVerifyPromptMeta> | null;
  attachmentVerify: boolean;
  verifyEvidenceDirectory: string | undefined;
  reviewGate: ReviewGate;
  prompt: string;
}

export function planStepPrompt(
  claimed: ClaimedStep,
  resumePrompt: string | null | undefined,
  paths: { plansDir: string },
): StepPromptPlan {
  const convId = claimed.conversationId;
  const isChief = claimed.step.kind === 'chief';
  const isReview = claimed.step.kind === 'review';
  const isVerify = claimed.step.kind === 'verify';
  const verifyMeta = isVerify ? parseVerifyPromptMeta(claimed.instruction ?? null) : null;
  const attachmentVerify = verifyMeta?.evidence === 'attachments';
  const reviewGate: ReviewGate =
    (isReview ? parseReviewPromptMeta(claimed.instruction ?? null)?.gate : undefined) ?? 'confirm';
  const basePrompt =
    resumePrompt ??
    (isChief || isReview || isVerify
      ? (claimed.instruction ?? '')
      : claimed.session.action === 'continue' && claimed.session.sessionId
        ? appendAnswers(
            claimed.instruction ?? CONTINUE_PROMPTS[claimed.step.kind],
            carriedAnswers(claimed),
          )
        : buildTaskPrompt(claimed));
  const promptWithPlanNote =
    basePrompt !== null && claimed.step.kind === 'plan'
      ? appendPlanLocationNote(basePrompt, join(paths.plansDir, convId, PLAN_FILE_NAME))
      : basePrompt;
  const prompt =
    promptWithPlanNote !== null &&
    promptWithPlanNote.trim() !== '' &&
    (isBuildStepKind(claimed.step.kind) ||
      claimed.step.kind === 'merge' ||
      (claimed.step.kind === 'verify' && !attachmentVerify)) &&
    (claimed.project?.repo ?? null) !== null
      ? appendWorkBranchNote(
          promptWithPlanNote,
          conversationBranch(convId),
          claimed.project?.repo?.baseBranch,
          claimed.project?.repo?.kind === 'hosted',
        )
      : promptWithPlanNote;
  return {
    isChief,
    isReview,
    verifyMeta,
    attachmentVerify,
    verifyEvidenceDirectory: verifyMeta?.evidenceDirectory,
    reviewGate,
    prompt,
  };
}
