import { createHash } from 'node:crypto';
import {
  COMPUTER_DESKTOP_TOOLS,
  COORDINATOR_WORKSPACE_TOOLS,
  coordinatorToolSourceId,
  type MachineAskBody,
  OWN_BROWSER_TOOL_DEF,
  OWN_COMPUTER_TOOLS,
  parseConnectorToolName,
  parseImageToolPayload,
  type RemoteToolDef,
  SUBAGENT_TOOL_NAME,
  TOOL_OUTPUT_MAX_BYTES,
  thrownErrorText,
} from '@cairn/shared';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import {
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { createToolSearchTool } from '@earendil-works/pi-durable/tool-search';
import { HttpError } from '../../lib/errors.js';
import { coordinatorToolDefs } from '../../services/coordinator-tool-defs.js';
import { createCutOffRecovery } from './cut-off-recovery.js';
import {
  type AttachmentImageTextResult,
  attachmentImageText,
  type ImageTextCacheEntry,
  type OcrRunner,
} from './image-text.js';
import { boundCoordinatorImages, prepareCoordinatorImage } from './images.js';
import type { MachineApi } from './machine-api.js';
import { deferToolsOf } from './models.js';
import { createToolArgsRepair, repairScatteredToolArguments } from './tool-args-repair.js';
import type { ToolSteerYieldController, ToolSteerYieldMode } from './tool-steer-yield.js';

export class ShutdownInterrupt extends Error {
  constructor() {
    super('Coordinator is shutting down');
    this.name = 'ShutdownInterrupt';
  }
}

export const COORDINATOR_CUT_OFF_MESSAGE =
  'Your last output was cut off at the length limit, so its tool call never ran. Retry with a shorter output, or split the work into smaller steps.';

export const COORDINATOR_TOOL_OUTPUT_MAX_BYTES = TOOL_OUTPUT_MAX_BYTES;

export type ToolChannel = Pick<
  MachineApi,
  'relayTool' | 'relayComputer' | 'askUser' | 'transcriptRow' | 'forGeneration'
>;

function imageReadMarker(fileName: string | undefined, read: AttachmentImageTextResult): string {
  const name = fileName ?? 'attachment';
  switch (read.via) {
    case 'caption':
      return `图片附件 ${name}：当前模型看不到图片，已由视觉模型 ${read.attribution ?? ''} 转录为文字`;
    case 'ocr':
      return `图片附件 ${name}：当前模型看不到图片，已由 tesseract OCR 转录为文字`;
    case 'ocr-empty':
      return `图片附件 ${name}：当前模型看不到图片，tesseract OCR 未发现文字`;
    case 'unreadable':
      return `图片附件 ${name}：当前模型看不到图片，视觉模型与 OCR 均不可用，未能读取`;
  }
}

const RELAY_COMPUTER_TOOL_NAMES: ReadonlySet<string> = new Set(
  [
    ...COMPUTER_DESKTOP_TOOLS,
    ...OWN_COMPUTER_TOOLS,
    OWN_BROWSER_TOOL_DEF,
    ...COORDINATOR_WORKSPACE_TOOLS,
  ].map((def) => def.name),
);

export const SCREENSHOT_UNAVAILABLE =
  'The current model cannot see screenshots, so screen actions are unavailable. Use browser_* or desktop_* tools; if they cannot do it, report that this step needs an image-capable model.';

export function askRequestId(stepId: string, callId: string): string {
  return `ask-${createHash('sha256').update(`${stepId}\0${callId}`).digest('hex').slice(0, 32)}`;
}

async function askThroughChannel(
  channel: ToolChannel,
  stepId: string,
  callId: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  shuttingDown: () => boolean,
): Promise<string> {
  const requestId = askRequestId(stepId, callId);
  try {
    const body: MachineAskBody = {
      requestId,
      questions: (args.questions ?? []) as MachineAskBody['questions'],
    };
    const settled = await channel.askUser(stepId, body, signal);
    if (shuttingDown()) throw new ShutdownInterrupt();
    return JSON.stringify(settled);
  } catch (error) {
    if (shuttingDown()) throw new ShutdownInterrupt();
    if (error instanceof HttpError && error.status === 422) throw error;
    return JSON.stringify({
      status: 'cancelled',
      requestId,
      answers: null,
      reason: `ask channel aborted: ${thrownErrorText(error)}`,
    });
  }
}

export interface StepResolver {
  stepFor(conversationId: string): Promise<string>;
  generationFor?(conversationId: string): number | undefined;
}

export interface StepGate extends StepResolver {
  current(): Promise<string>;
  set(stepId: string | null): void;
}

export interface ConversationGate extends StepResolver {
  set(conversationId: string, stepId: string | null, generation?: number): void;
}

export function createConversationGate(): ConversationGate {
  const steps = new Map<string, string>();
  const generations = new Map<string, number>();
  return {
    stepFor: async (conversationId) => {
      const stepId = steps.get(conversationId);
      if (stepId === undefined) {
        throw new Error(
          `Coordinator tool call for conversation ${conversationId} has no live step`,
        );
      }
      return stepId;
    },
    generationFor: (conversationId) => generations.get(conversationId),
    set: (conversationId, stepId, generation) => {
      if (stepId === null) {
        steps.delete(conversationId);
        generations.delete(conversationId);
      } else {
        steps.set(conversationId, stepId);
        if (generation === undefined) generations.delete(conversationId);
        else generations.set(conversationId, generation);
      }
    },
  };
}

export function createStepGate(): StepGate {
  let stepId: string | null = null;
  let waiters: ((id: string) => void)[] = [];
  const current = () =>
    stepId !== null
      ? Promise.resolve(stepId)
      : new Promise<string>((resolve) => waiters.push(resolve));
  return {
    current,
    stepFor: current,
    set: (next) => {
      stepId = next;
      if (next === null) return;
      const ready = waiters;
      waiters = [];
      for (const resolve of ready) resolve(next);
    },
  };
}

const EMPTY_PARAMETERS = { type: 'object', properties: {} };

const NON_YIELDING_TOOLS: ReadonlySet<string> = new Set([
  'ask_user',
  'request_takeover',
  'request_secret',
]);

function toolYieldMode(def: RemoteToolDef, params: Record<string, unknown>): ToolSteerYieldMode {
  if (NON_YIELDING_TOOLS.has(def.name)) return 'none';
  if (def.name === 'user_computer_shell' || def.name === 'bash') {
    const hasCancel = typeof params.cancelCallId === 'string' && params.cancelCallId.trim() !== '';
    return hasCancel ? 'none' : 'detach_shell';
  }
  return def.replaySafe === true ? 'interrupt_readonly' : 'none';
}

function interruptedReadonlyOutput(toolName: string): { output: TextContent[] } {
  return {
    output: [
      {
        type: 'text',
        text: JSON.stringify({
          status: 'interrupted_by_user_message',
          tool: toolName,
          note: 'Stopped early because a new user message arrived; address the latest user message first and re-run this read-only lookup only if still needed.',
        }),
      },
    ],
  };
}

export function coordinatorTool(
  def: RemoteToolDef,
  channel: ToolChannel,
  gate: StepResolver,
  shuttingDown: () => boolean = () => false,
  beforeTool?: (signal?: AbortSignal, conversationId?: string) => Promise<void>,
  storeId?: () => string | undefined,
  ocrRunner?: OcrRunner,
  imageTextCache?: Map<string, ImageTextCacheEntry>,
  toolSteer?: ToolSteerYieldController,
): ToolRegistration {
  const parameters = (def.parameters ?? EMPTY_PARAMETERS) as object;
  const replay = def.replaySafe === true || def.name === 'ask_user' ? 'safe' : 'unsafe';
  return defineTool({
    name: def.name,
    description: def.description,
    parameters,
    ...(replay === 'safe' && {
      prepareArguments: (args: unknown) => repairScatteredToolArguments(args, parameters) as object,
    }),
    replay,
    outputLimits: { maxBytes: COORDINATOR_TOOL_OUTPUT_MAX_BYTES, retain: 'head' },
    execute: async (args, api, context) => {
      const conversationId = String(api.conversationId);
      const stepId = await gate.stepFor(conversationId);
      const generation = gate.generationFor?.(conversationId);
      const scoped =
        generation !== undefined && channel.forGeneration !== undefined
          ? channel.forGeneration(stepId, generation)
          : channel;
      await beforeTool?.(context.abortSignal, conversationId);
      const store = storeId?.();
      const callId = store === undefined ? api.callId : coordinatorToolSourceId(store, api.callId);
      const params = args as Record<string, unknown>;
      const yieldMode = toolYieldMode(def, params);
      const steerHandle = toolSteer?.watchCall(conversationId, yieldMode, context.abortSignal);
      const callAbortSignal = steerHandle?.abortSignal ?? context.abortSignal;
      const callDetachSignal = steerHandle?.detachSignal;
      let driving: Promise<Awaited<ReturnType<typeof api.models.getModel>>> | undefined;
      const drivingModel = () =>
        (driving ??= api
          .agent(context)
          .then((agent) =>
            agent.model === undefined
              ? undefined
              : api.models.getModel(agent.model.provider, agent.model.modelId),
          ));
      try {
        if (def.name === 'ask_user') {
          const text = await askThroughChannel(
            scoped,
            stepId,
            callId,
            params,
            context.abortSignal,
            shuttingDown,
          );
          return { output: [{ type: 'text', text }] };
        }
        if (RELAY_COMPUTER_TOOL_NAMES.has(def.name)) {
          const seesImages = (await drivingModel())?.input.includes('image') === true;
          if (!seesImages && (def.name === 'computer_observe' || def.name === 'computer_act')) {
            return { output: [{ type: 'text', text: SCREENSHOT_UNAVAILABLE }], isError: true };
          }
          const result = await scoped.relayComputer(
            stepId,
            def.name,
            params,
            callId,
            callAbortSignal,
            callDetachSignal,
          );
          if (yieldMode === 'interrupt_readonly' && steerHandle?.didYield()) {
            return interruptedReadonlyOutput(def.name);
          }
          const images = seesImages
            ? await Promise.all(
                (result.images ?? []).map((image) =>
                  prepareCoordinatorImage(image.data, image.mimeType),
                ),
              )
            : [];
          return { output: [{ type: 'text', text: result.text }, ...images] };
        }
        const text = await scoped.relayTool(stepId, def.name, params, callId, callAbortSignal);
        if (yieldMode === 'interrupt_readonly' && steerHandle?.didYield()) {
          return interruptedReadonlyOutput(def.name);
        }
        if (def.name === 'attachment' || def.name === 'read_file') {
          const attachment = parseImageToolPayload(text);
          if (attachment !== null) {
            const model = await drivingModel();
            if (model?.input.includes('image') === true) {
              const imageBlock = await prepareCoordinatorImage(
                attachment.content,
                attachment.mimeType,
              );
              const meta =
                attachment.attachmentToken === undefined
                  ? []
                  : [
                      {
                        type: 'text' as const,
                        text: JSON.stringify({
                          id: attachment.id,
                          fileName: attachment.fileName,
                          attachmentToken: attachment.attachmentToken,
                        }),
                      },
                    ];
              return { output: [imageBlock, ...meta] };
            }
            const read = await attachmentImageText({
              models: api.models,
              image: {
                fileName: attachment.fileName ?? 'attachment',
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                content: attachment.content,
              },
              prepareImage: prepareCoordinatorImage,
              preferProvider: model?.provider,
              ocr: ocrRunner,
              signal: context.abortSignal,
              ...(imageTextCache === undefined ? {} : { cache: imageTextCache }),
            });
            const markerId = createHash('sha256')
              .update(attachment.content)
              .digest('hex')
              .slice(0, 10);
            await channel
              .transcriptRow(stepId, {
                id: `image-read-${stepId}-${markerId}`,
                role: 'system',
                content: imageReadMarker(attachment.fileName, read),
                createdAt: Date.now(),
              })
              .catch(() => undefined);
            const textOut =
              attachment.attachmentToken === undefined
                ? read.text
                : `${read.text}\nattachmentToken=${attachment.attachmentToken}`;
            return { output: [{ type: 'text', text: textOut }] };
          }
        }
        return { output: [{ type: 'text', text }] };
      } catch (error) {
        if (error instanceof ShutdownInterrupt) throw error;
        if (yieldMode === 'interrupt_readonly' && steerHandle?.didYield()) {
          return interruptedReadonlyOutput(def.name);
        }
        return { output: [{ type: 'text', text: thrownErrorText(error) }], isError: true };
      } finally {
        steerHandle?.dispose();
      }
    },
  });
}

export { CORE_COORDINATOR_TOOLS } from '@cairn/shared';

export const TOOL_SEARCH_TOOL = 'tool_search';
export const CALL_TOOL_TOOL = 'call_tool';

function firstSentence(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  const end = line.search(/[.。](\s|$)/);
  return end < 0 ? line : line.slice(0, end + 1);
}

const COMPACT_CONNECTOR_NAME_LIMIT = 8;

function builtinCategory(name: string): string {
  if (/project|build|gate|merge_builds/.test(name)) return 'Projects & Builds';
  if (/todo|task|step|schedule/.test(name)) return 'Todos & Tasks';
  if (/doc|memory|history|result|secret/.test(name)) return 'Docs & Memory';
  if (/thread|message|ask|answer|mail|reply/.test(name)) return 'Threads & Comms';
  if (/browser|computer|desktop|phone|bash|read|edit|write|attach/.test(name))
    return 'Workspace & Computer';
  return 'Other';
}

function summarizeConnectors(tools: readonly RemoteToolDef[], onDemand: boolean): string[] {
  const bySlug = new Map<string, RemoteToolDef[]>();
  for (const def of tools) {
    const parsed = parseConnectorToolName(def.name);
    if (parsed === null) continue;
    const list = bySlug.get(parsed.slug) ?? [];
    list.push(def);
    bySlug.set(parsed.slug, list);
  }
  const lines: string[] = [];
  for (const [slug, group] of bySlug) {
    const tag = onDemand ? ', on-demand' : '';
    if (!onDemand && group.length <= COMPACT_CONNECTOR_NAME_LIMIT) {
      lines.push(
        `- connector_${slug} (${group.length} tools): ${group.map((d) => d.name).join(', ')}`,
      );
    } else {
      const sample = group
        .slice(0, 4)
        .map((d) => d.name)
        .join(', ');
      const action = onDemand ? ' to mount and load' : '';
      lines.push(
        `- connector_${slug} (${group.length} tools${tag}): search "${slug}" or keywords (e.g. ${sample})${action}`,
      );
    }
  }
  return lines;
}

export function toolSearchDescription(
  deferred: readonly RemoteToolDef[],
  onDemand: readonly RemoteToolDef[] = [],
): string {
  const builtins = deferred.filter((def) => parseConnectorToolName(def.name) === null);
  const connectors = deferred.filter((def) => parseConnectorToolName(def.name) !== null);
  const byCategory = new Map<string, string[]>();
  for (const def of builtins) {
    const category = builtinCategory(def.name);
    const list = byCategory.get(category) ?? [];
    list.push(def.name);
    byCategory.set(category, list);
  }
  const categoryLines = [...byCategory.entries()].map(
    ([category, names]) => `- ${category}: ${names.join(', ')}`,
  );
  const connectorLines = [
    ...summarizeConnectors(connectors, false),
    ...summarizeConnectors(onDemand, true),
  ];
  return [
    'Load tools that are not in your tool list yet. Search by what you want to do or by tool names; pass several names at once to load them together. Available domains:',
    ...categoryLines,
    ...connectorLines,
    `A loaded tool is either added to your tool list from your next call, or, when the result says so, called through ${CALL_TOOL_TOOL}.`,
  ].join('\n');
}

function matchingOnDemandSlugs(query: string, onDemand: readonly RemoteToolDef[]): string[] {
  if (onDemand.length === 0) return [];
  const lowerQuery = query.toLowerCase();
  const terms = lowerQuery.split(/[^a-z0-9_]+/).filter((term) => term.length >= 2);
  if (terms.length === 0) return [];
  const matched = new Set<string>();
  for (const def of onDemand) {
    const parsed = parseConnectorToolName(def.name);
    if (parsed === null || matched.has(parsed.slug)) continue;
    const slugLower = parsed.slug.toLowerCase();
    if (lowerQuery.includes(slugLower)) {
      matched.add(parsed.slug);
      continue;
    }
    const haystack = `${def.name} ${def.description}`.toLowerCase();
    if (terms.some((term) => haystack.includes(term))) {
      matched.add(parsed.slug);
    }
  }
  return [...matched];
}

function scoreOnDemandTool(
  def: RemoteToolDef,
  lowerQuery: string,
  terms: readonly string[],
): number {
  const nameLower = def.name.toLowerCase();
  const parsed = parseConnectorToolName(def.name);
  const actionLower = parsed?.tool.toLowerCase() ?? nameLower;
  const descLower = def.description.toLowerCase();
  let score = 0;
  if (lowerQuery.includes(actionLower)) score += 10;
  for (const term of terms) {
    if (actionLower.includes(term)) score += 4;
    else if (nameLower.includes(term)) score += 2;
    if (descLower.includes(term)) score += 1;
  }
  return score;
}

function rankMountedDefs(
  query: string,
  mountedDefs: readonly RemoteToolDef[],
  max: number,
): string[] {
  const lowerQuery = query.toLowerCase();
  const terms = lowerQuery.split(/[^a-z0-9_]+/).filter((term) => term.length >= 2);
  return mountedDefs
    .map((def) => ({ name: def.name, score: scoreOnDemandTool(def, lowerQuery, terms) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((entry) => entry.name);
}

function toolSearchTool(
  deferred: readonly RemoteToolDef[],
  onDemand: readonly RemoteToolDef[] = [],
  onMountOnDemand?: (slugs: readonly string[]) => void,
): ToolRegistration {
  const native = createToolSearchTool();
  return defineTool({
    name: TOOL_SEARCH_TOOL,
    description: toolSearchDescription(deferred, onDemand),
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you want to do, or tool names.' },
        limit: { type: 'number', description: 'Most tools to load, default 8.' },
      },
      required: ['query'],
    },
    replay: 'safe',
    execute: async (args, api, context) => {
      const { query, limit } = args as { query: string; limit?: number };
      const matchedSlugs = matchingOnDemandSlugs(query, onDemand);
      let mountedDefs: RemoteToolDef[] = [];
      if (matchedSlugs.length > 0 && onMountOnDemand !== undefined) {
        onMountOnDemand(matchedSlugs);
        const slugSet = new Set(matchedSlugs);
        mountedDefs = onDemand.filter((def) => {
          const parsed = parseConnectorToolName(def.name);
          return parsed !== null && slugSet.has(parsed.slug);
        });
      }
      const catalog = mountedDefs.length > 0 ? [...deferred, ...mountedDefs] : deferred;
      const agent = await api.agent(context);
      const model =
        agent.model === undefined
          ? undefined
          : api.models.getModel(agent.model.provider, agent.model.modelId);
      const max = limit ?? 8;
      const named = catalog
        .filter((def) => new RegExp(`\\b${def.name}\\b`).test(query))
        .map((def) => def.name);
      let names: string[];
      if (named.length > 0) {
        names = named;
      } else {
        const nativeLoaded =
          (
            (
              await native.execute(
                { query, ...(limit === undefined ? {} : { limit }) },
                api,
                context,
              )
            ).details as { loaded?: string[] } | undefined
          )?.loaded ?? [];
        const onDemandHits = mountedDefs.length > 0 ? rankMountedDefs(query, mountedDefs, max) : [];
        const combined = [...new Set([...onDemandHits, ...nativeLoaded])];
        names = combined.slice(0, max);
      }
      if (model !== undefined && deferToolsOf(model) === 'native') {
        const offered = new Set(agent.tools.map((tool) => tool.name));
        const load = names.filter((name) => !offered.has(name));
        const text =
          names.length === 0
            ? 'No matching tools found.'
            : `Available from your next call:\n${names
                .map(
                  (name) =>
                    `- ${name}: ${firstSentence(catalog.find((def) => def.name === name)?.description ?? '')}`,
                )
                .join('\n')}`;
        return {
          output: [{ type: 'text', text }],
          details: { loaded: load },
          ...(load.length === 0 ? {} : { control: { addTools: load } }),
        };
      }
      const defs = names.flatMap((name) => catalog.filter((def) => def.name === name));
      const text =
        defs.length === 0
          ? 'No matching tools found.'
          : named.length === 0
            ? `Matching tools; search again with the names you need to load them:\n${defs
                .map((def) => `- ${def.name}: ${firstSentence(def.description)}`)
                .join('\n')}`
            : `Call these with ${CALL_TOOL_TOOL} {name, arguments}; they are not in your tool list.\n\n${defs
                .map(
                  (def) =>
                    `## ${def.name}\n${def.description}\nParameters: ${JSON.stringify(def.parameters ?? EMPTY_PARAMETERS)}`,
                )
                .join('\n\n')}`;
      return { output: [{ type: 'text', text }], details: { loaded: [] } };
    },
  });
}

function nestedOutput(value: unknown): (TextContent | ImageContent)[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }];
  const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return items.flatMap((item): (TextContent | ImageContent)[] => {
    if (typeof item === 'object' && item !== null && 'type' in item) {
      if (item.type === 'text' || item.type === 'image')
        return [item as TextContent | ImageContent];
    }
    return [{ type: 'text', text: JSON.stringify(item) }];
  });
}

function callToolTool(deferred: readonly RemoteToolDef[]): ToolRegistration {
  const names = new Set(deferred.map((def) => def.name));
  return defineTool({
    name: CALL_TOOL_TOOL,
    description: `Call a tool that ${TOOL_SEARCH_TOOL} returned with its parameters instead of adding it to your tool list. Pass its name and its arguments as an object.`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: `Tool name from ${TOOL_SEARCH_TOOL}.` },
        arguments: { type: 'object', description: 'The tool arguments.' },
      },
      required: ['name'],
    },
    execute: async (args, api, context) => {
      const { name, arguments: params } = args as { name: string; arguments?: unknown };
      if (!names.has(name)) {
        return {
          output: [
            {
              type: 'text',
              text: `${name} is not a tool ${CALL_TOOL_TOOL} can run; find one with ${TOOL_SEARCH_TOOL}.`,
            },
          ],
          isError: true,
        };
      }
      const result = await api.executeTool(
        name,
        (typeof params === 'object' && params !== null ? params : {}) as never,
        context,
      );
      const output = nestedOutput(result.structuredOutput);
      const diagnostics = result.diagnostics.map((d) => d.message).filter((m) => m !== '');
      return {
        output:
          output.length > 0 || diagnostics.length === 0
            ? output
            : [{ type: 'text', text: diagnostics.join('\n') }],
        isError: result.isError,
      };
    },
  });
}

export function coordinatorToolsExtension(
  channel: ToolChannel,
  gate: StepResolver,
  options: {
    routerTools?: boolean;
    desktopTools?: boolean;
    ownComputer?: boolean;
    ownComputerWorkspace?: boolean;
    ownBrowser?: boolean;
    agentBrowser?: boolean;
    takeover?: boolean;
    workspaceTools?: boolean;
    connectorTools?: RemoteToolDef[];
    onDemandTools?: readonly RemoteToolDef[];
    onMountOnDemand?: (slugs: readonly string[]) => void;
    remoteTools?: readonly RemoteToolDef[];
    loaded?: ReadonlySet<string>;
    shuttingDown?: () => boolean;
    beforeTool?: (signal?: AbortSignal, conversationId?: string) => Promise<void>;
    onToolRound?: (conversationId: string, active: boolean) => void;
    toolSteer?: ToolSteerYieldController;
    storeId?: () => string | undefined;
    ocrRunner?: OcrRunner;
    imageTextCache?: Map<string, ImageTextCacheEntry>;
  } = {},
) {
  const byName = (a: RemoteToolDef, b: RemoteToolDef) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  const sortedConnectorTools = [...(options.connectorTools ?? [])].sort(byName);
  const defs =
    options.remoteTools !== undefined
      ? [...options.remoteTools]
      : [...coordinatorToolDefs({ ...options, includeSubagent: false }), ...sortedConnectorTools];
  const loaded = options.loaded;
  const deferred = loaded === undefined ? [] : defs.filter((def) => !loaded.has(def.name));
  const onDemand = [...(options.onDemandTools ?? [])].sort(byName);
  return defineExtension({
    name: 'cairn-coordinator-tools',
    hooks: [
      createCutOffRecovery(COORDINATOR_CUT_OFF_MESSAGE).hook,
      createToolArgsRepair(),
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
          const convId = String(api.conversationId);
          options.onToolRound?.(convId, false);
          options.toolSteer?.clearConversation(convId);
          await options.beforeTool?.(context.abortSignal, convId);
          return { messages: boundCoordinatorImages(messages) };
        },
        afterResponse: (message, api) => {
          const asked = new Set<string>();
          message.content = message.content.filter((block) => {
            if (block.type !== 'toolCall' || block.name !== 'ask_user') return true;
            const call = JSON.stringify([block.arguments, block.argumentsError]);
            if (asked.has(call)) return false;
            asked.add(call);
            return true;
          });
          if (
            message.stopReason === 'toolUse' &&
            message.content.some(
              (block) => block.type === 'toolCall' && block.name !== SUBAGENT_TOOL_NAME,
            )
          ) {
            options.onToolRound?.(String(api.conversationId), true);
          }
        },
        afterTools: (_assistant, _results, api) => {
          const convId = String(api.conversationId);
          options.onToolRound?.(convId, false);
          options.toolSteer?.clearConversation(convId);
        },
      }),
    ],
    tools: [
      ...defs.map((def): ToolRegistration => {
        const tool = coordinatorTool(
          def,
          channel,
          gate,
          options.shuttingDown,
          options.beforeTool,
          options.storeId,
          options.ocrRunner,
          options.imageTextCache,
          options.toolSteer,
        );
        return deferred.includes(def) ? { ...tool, deferred: true } : tool;
      }),
      ...(deferred.length > 0 || onDemand.length > 0
        ? [toolSearchTool(deferred, onDemand, options.onMountOnDemand), callToolTool(deferred)]
        : []),
    ],
  });
}
