import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'cairn-stdio-probe', version: '0.1.0' });
server.registerTool(
  'probe_echo',
  {
    description: 'Echo probe text',
    inputSchema: { text: z.string() },
  },
  ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }),
);
await server.connect(new StdioServerTransport());
