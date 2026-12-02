import { afterEach, expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { CrewMcpHttp } from '../src/core/crew/crewMcpHttp';
import type { TeamPort, ToolCtx } from '../src/core/crew/teamTools';

let server: CrewMcpHttp | null = null;
afterEach(() => server?.stop());

async function setup() {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/mcp-proj');
  store.createTickets(p.id, [{ key: 'a', title: 'Version line', spec: 's', acceptance: ['works'], dependsOn: [], assignee: 'Lina' }]);
  const team = { store, nativeFor: () => false } as unknown as TeamPort;
  const ctx: ToolCtx = { team, sessionId: 1, character: 'Lina', role: 'dev', projectId: p.id, ticketId: null };
  server = new CrewMcpHttp();
  await server.start();
  return { ctx };
}

async function connect(url: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

test("a session's secret path lists the crew tools and runs them as that session", async () => {
  const { ctx } = await setup();
  const { url } = server!.register(ctx);
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{64}$/);
  const client = await connect(url);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  expect(tools).toContain('update_ticket');
  expect(tools).toContain('recall');
  const r = await client.callTool({ name: 'list_tickets', arguments: {} });
  expect((r.content as { text: string }[])[0].text).toContain('Version line');
  await client.close();
});

test('a wrong or released path gets 404 and runs nothing', async () => {
  const { ctx } = await setup();
  const { url, release } = server!.register(ctx);
  const wrong = url.replace(/[0-9a-f]{64}$/, 'f'.repeat(64));
  expect((await fetch(wrong, { method: 'POST', body: '{}' })).status).toBe(404);
  release();
  await expect(connect(url)).rejects.toThrow();
});
