import {
  AGENT_TOOL_MERGE,
  AGENT_TOOL_PUSH,
  type AgentBackend,
  type DeliveredImage,
  type ProviderConfig,
} from '@cairn/shared';
import { claudeCodeSubscriptionMissingMessage } from './claude-code-auth.js';
import { daemonText } from './machine-locale.js';
import { type AttachmentDownloader, resolveDeliveredPrompt } from './step-attachments.js';

export function devinSubscriptionMissingMessage(): string {
  return daemonText('daemon.preflight.devin_missing');
}

export function antigravitySubscriptionMissingMessage(): string {
  return daemonText('daemon.preflight.antigravity_missing');
}

export function doubaoSubscriptionMissingMessage(): string {
  return daemonText('daemon.preflight.doubao_missing');
}

export function agentStepRefusal(input: {
  stepKind: string;
  agentTools: readonly string[] | undefined;
  runtimeId: string | null;
  hasSubscriptionToken: boolean;
  hasDevinToken?: boolean;
  hasAntigravityToken?: boolean;
  hasAntigravityHostAuth?: boolean;
  hasDoubaoHostAuth?: boolean;
}): string | null {
  const agentTools = input.agentTools;
  if (input.stepKind === 'merge' && agentTools !== undefined) {
    const missing = [AGENT_TOOL_MERGE, AGENT_TOOL_PUSH].filter((t) => !agentTools.includes(t));
    if (missing.length > 0) {
      return daemonText('daemon.preflight.missing_tools', {
        tools: missing.join(daemonText('daemon.list.quoted_separator')),
      });
    }
  }
  if (input.runtimeId === 'claude-code' && !input.hasSubscriptionToken) {
    return claudeCodeSubscriptionMissingMessage();
  }
  if (input.runtimeId === 'devin' && input.hasDevinToken !== true) {
    return devinSubscriptionMissingMessage();
  }
  if (
    input.runtimeId === 'antigravity' &&
    input.hasAntigravityToken !== true &&
    input.hasAntigravityHostAuth !== true
  ) {
    return antigravitySubscriptionMissingMessage();
  }
  if (input.runtimeId === 'doubao' && input.hasDoubaoHostAuth !== true) {
    return doubaoSubscriptionMissingMessage();
  }
  return null;
}

export async function probeModelImageSupport(
  backend: AgentBackend,
  provider: ProviderConfig,
  modelId: string,
  log: (message: string) => void,
): Promise<boolean | null> {
  try {
    return (await backend.modelSupportsImages?.(provider, modelId)) ?? null;
  } catch (err) {
    log(
      `image support probe failed (assuming unknown): ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

export interface StepPromptDelivery {
  imageSupport: boolean | null;
  deliveryPrompt: string | null;
  promptImages: DeliveredImage[] | undefined;
  skippedNoVisionCount: number;
}

export async function prepareStepPromptDelivery(input: {
  backend: AgentBackend;
  provider: ProviderConfig;
  modelId: string;
  modelKey: string;
  isChief: boolean;
  prompt: string | null;
  stepId: string;
  client: AttachmentDownloader;
  materializeDir: string;
  rememberImageSupport: (support: boolean | null) => void;
  log: (message: string) => void;
}): Promise<StepPromptDelivery> {
  const { isChief, prompt, log } = input;
  const imageSupport = isChief
    ? null
    : await probeModelImageSupport(input.backend, input.provider, input.modelId, log);
  input.rememberImageSupport(imageSupport);
  if (isChief || prompt === null) {
    return {
      imageSupport,
      deliveryPrompt: prompt,
      promptImages: undefined,
      skippedNoVisionCount: 0,
    };
  }
  const resolved = await resolveDeliveredPrompt({
    text: prompt,
    stepId: input.stepId,
    client: input.client,
    materializeDir: input.materializeDir,
    log,
    imageSupport,
    ...(input.backend.describeImage === undefined
      ? {}
      : { describeImage: input.backend.describeImage.bind(input.backend, input.provider) }),
  });
  if (resolved.skippedNoVision > 0) {
    log(
      `image attachment not delivered inline: model ${input.modelKey} does not support images (${resolved.skippedNoVision} image(s) delivered as text or file instead)`,
    );
  }
  return {
    imageSupport,
    deliveryPrompt: resolved.text,
    promptImages: resolved.images,
    skippedNoVisionCount: resolved.skippedNoVision,
  };
}
