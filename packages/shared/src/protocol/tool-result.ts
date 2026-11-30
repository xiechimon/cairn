import type { RemoteToolDef } from './chief-tools.js';

export const READ_RESULT_TOOL = 'read_result';
export const TOOL_RESULT_PREVIEW_OVER_CHARS = 2_000;
export const TOOL_RESULT_PREVIEW_CHARS = 1_500;
export const TOOL_RESULT_PAGE_CHARS = 4_000;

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
