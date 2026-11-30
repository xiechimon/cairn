import type { CoordinatorWorkspaceTool } from '@cairn/shared';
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

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content
    .map((block) => (block.type === 'text' ? (block.text ?? '') : `[${block.type} omitted]`))
    .join('\n');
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
        return createReadTool(cwd).execute(callId, parsed(readParams, tool, params), signal);
      case 'edit':
        return createEditTool(cwd).execute(callId, parsed(editParams, tool, params), signal);
      case 'write':
        return createWriteTool(cwd).execute(callId, parsed(writeParams, tool, params), signal);
    }
  };
  try {
    const result = (await run()) as {
      content: readonly { type: string; text?: string }[];
      isError?: boolean;
    };
    return { text: textOf(result.content), isError: result.isError === true };
  } catch (error) {
    if (error instanceof WorkspaceToolArgumentsError) throw error;
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  }
}
