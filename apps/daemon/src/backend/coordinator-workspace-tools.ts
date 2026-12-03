import {
  COMPUTER_IMAGES_MAX,
  type ComputerImage,
  type CoordinatorWorkspaceTool,
  computerImageSchema,
} from '@cairn/shared';
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { runtimeChildEnv } from './otel.js';

export interface WorkspaceToolOutcome {
  text: string;
  isError: boolean;
  images?: ComputerImage[];
  exitCode?: number;
}

const BASH_TIMEOUT_DEFAULT_MS = 5 * 60_000;

const bashParams = z.object({
  command: z.string().min(1).max(100_000),
  timeoutMs: z.number().int().positive().max(3_600_000).optional(),
});
const readParams = z.object({
  path: z.string().min(1).max(4096),
  offset: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
});
const editParams = z.object({
  path: z.string().min(1).max(4096),
  edits: z.array(z.object({ oldText: z.string().min(1), newText: z.string() })).min(1),
});
const writeParams = z.object({ path: z.string().min(1).max(4096), content: z.string() });

export class WorkspaceToolArgumentsError extends Error {}

function parsed<T>(schema: z.ZodType<T>, tool: string, params: unknown): T {
  const result = schema.safeParse(params);
  if (!result.success) {
    throw new WorkspaceToolArgumentsError(`The ${tool} call has invalid arguments, so nothing ran`);
  }
  return result.data;
}

type ContentBlock = { type: string; text?: string; data?: string; mimeType?: string };

function imagesOf(content: readonly ContentBlock[]): ComputerImage[] {
  return content
    .flatMap((block) => {
      if (block.type !== 'image') return [];
      const parsed = computerImageSchema.safeParse({ data: block.data, mimeType: block.mimeType });
      return parsed.success ? [parsed.data] : [];
    })
    .slice(0, COMPUTER_IMAGES_MAX);
}

const IMAGE_NOT_RETURNED =
  '[image not returned: only PNG, JPEG or WebP up to about 3 MiB come back as images; shrink or convert it with bash (for example to a smaller JPEG) and read it again]';

function textOf(content: readonly ContentBlock[], images: number): string {
  const lines: string[] = [];
  let kept = images;
  for (const block of content) {
    if (block.type === 'text') lines.push(block.text ?? '');
    else if (block.type === 'image' && kept > 0) kept -= 1;
    else lines.push(block.type === 'image' ? IMAGE_NOT_RETURNED : `[${block.type} omitted]`);
  }
  return lines.join('\n');
}

export async function runCoordinatorWorkspaceTool(
  tool: CoordinatorWorkspaceTool,
  params: unknown,
  cwd: string,
  callId: string,
  signal: AbortSignal,
): Promise<WorkspaceToolOutcome> {
  const run = async () => {
    switch (tool) {
      case 'bash': {
        const args = parsed(bashParams, tool, params);
        return createBashTool(cwd, {
          exposeSessionEnvironment: false,
          spawnHook: (context) => ({ ...context, env: runtimeChildEnv({}, context.env) }),
        }).execute(
          callId,
          {
            command: args.command,
            timeout: Math.ceil((args.timeoutMs ?? BASH_TIMEOUT_DEFAULT_MS) / 1000),
          },
          signal,
        );
      }
      case 'read':
        return createReadTool(cwd, { autoResizeImages: false }).execute(
          callId,
          parsed(readParams, tool, params),
          signal,
        );
      case 'edit':
        return createEditTool(cwd).execute(callId, parsed(editParams, tool, params), signal);
      case 'write':
        return createWriteTool(cwd).execute(callId, parsed(writeParams, tool, params), signal);
    }
  };
  try {
    const result = (await run()) as {
      content: readonly ContentBlock[];
      isError?: boolean;
      structuredContent?: unknown;
    };
    const images = imagesOf(result.content);
    const structured = result.structuredContent;
    const exitCode =
      structured !== null &&
      typeof structured === 'object' &&
      'exit_code' in structured &&
      typeof structured.exit_code === 'number' &&
      Number.isInteger(structured.exit_code)
        ? structured.exit_code
        : undefined;
    return {
      text: textOf(result.content, images.length),
      isError: result.isError === true,
      ...(images.length > 0 ? { images } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  } catch (error) {
    if (error instanceof WorkspaceToolArgumentsError) throw error;
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  }
}
