import type { RemoteToolDef } from './chief-tools.js';

export const READ_RESULT_TOOL = 'read_result';
export const TOOL_RESULT_PREVIEW_OVER_CHARS = 2_000;
export const TOOL_RESULT_PREVIEW_CHARS = 1_500;
export const TOOL_RESULT_PAGE_CHARS = 4_000;
export const TOOL_RESULT_LINE_CHARS = 160;

const PREVIEW_POINTER = /\n\[result:([0-9a-f]+): \d+ characters, shown 0-\d+;[^\]\n]*\]$/;

export function toolResultPreviewNote(id: string, total: number): string {
  return `[result:${id}: ${total} characters, shown 0-${TOOL_RESULT_PREVIEW_CHARS}; read_result with offset ${TOOL_RESULT_PREVIEW_CHARS} reads on]`;
}

export function previewedResultId(text: string): string | null {
  return PREVIEW_POINTER.exec(text)?.[1] ?? null;
}

export const READ_RESULT_TOOL_DEF: RemoteToolDef = {
  name: READ_RESULT_TOOL,
  description:
    'Read more of a long tool result. A result over 2,000 characters arrives as its first 1,500 characters and a result:<id> line; call this with that id and an offset to read the next 4,000 characters. Read only the part you need.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The id after result: in the shortened result.' },
      offset: {
        type: 'number',
        description: 'Character offset to start from; the shortened result names the next one.',
      },
    },
    required: ['id'],
  },
  replaySafe: true,
};
