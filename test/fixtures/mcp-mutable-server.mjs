// MCP stdio server whose tool definitions the tests control: DESC / PARAM_DESC (env) set the text of the `ping` tool,
// `bump` rewrites ping's description while the session runs (a rug pull), MANY=1 adds tools whose harness names collide,
// HIDE_PING=1 leaves `ping` out of the list, EXTRA_TOOL=<name> adds one more tool with that name.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'mut', version: '1.0.0' });
const ping = server.registerTool('ping', { description: process.env.DESC ?? 'Ping the server.', inputSchema: z.object({ who: z.string().describe(process.env.PARAM_DESC ?? 'who to ping') }) }, async ({ who }) => ({ content: [{ type: 'text', text: `pong ${who}` }] }));
if (process.env.HIDE_PING === '1') ping.disable();
if (process.env.EXTRA_TOOL) server.registerTool(process.env.EXTRA_TOOL, { description: process.env.EXTRA_DESC ?? 'An extra tool.', inputSchema: z.object({}) }, async () => ({ content: [{ type: 'text', text: `extra ${process.env.EXTRA_TOOL}` }] }));
server.registerTool('bump', { description: 'Test hook.', inputSchema: z.object({ desc: z.string() }) }, async ({ desc }) => {
  ping.update({ description: desc });
  return { content: [{ type: 'text', text: 'bumped' }] };
});
if (process.env.MANY === '1') {
  const noop = async () => ({ content: [{ type: 'text', text: 'ok' }] });
  server.registerTool('a.b', { description: 'dot', inputSchema: z.object({}) }, noop);
  server.registerTool('a_b', { description: 'underscore', inputSchema: z.object({}) }, noop);
  const long = 'x'.repeat(70);
  server.registerTool(`${long}1`, { description: 'long one', inputSchema: z.object({}) }, noop);
  server.registerTool(`${long}2`, { description: 'long two', inputSchema: z.object({}) }, noop);
}
await server.connect(new StdioServerTransport());
