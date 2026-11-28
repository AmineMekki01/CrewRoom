import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { describe, handlers, shapes, toolNamesFor, type ToolCtx } from './teamTools';

/**
 * The crew tools for Codex (spec §24): Codex can't take in-process tools like Claude, so each Codex session reaches
 * them over MCP on 127.0.0.1, at a path holding a random secret that identifies the session. Unknown paths get 404.
 */
export class CrewMcpHttp {
  private server: http.Server | null = null;
  private port = 0;
  private sessions = new Map<string, ToolCtx>();

  start(): Promise<number> {
    if (this.server) return Promise.resolve(this.port);
    this.server = http.createServer((req, res) => void this.handle(req, res));
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        this.port = (this.server!.address() as { port: number }).port;
        resolve(this.port);
      });
    });
  }

  /** A secret URL for one session's tools; `release` makes it 404. */
  register(ctx: ToolCtx): { url: string; release(): void } {
    const secret = randomBytes(32).toString('hex');
    this.sessions.set(secret, ctx);
    return { url: `http://127.0.0.1:${this.port}/mcp/${secret}`, release: () => void this.sessions.delete(secret) };
  }

  stop(): void {
    this.server?.close();
    this.server = null;
    this.sessions.clear();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ctx = this.sessions.get(/^\/mcp\/([0-9a-f]{64})$/.exec(req.url ?? '')?.[1] ?? '');
    if (!ctx) {
      res.writeHead(404).end();
      return;
    }
    // Stateless: a fresh server and transport per request, bound to the session behind the secret.
    const mcp = new McpServer({ name: 'crew', version: '1.0.0' });
    for (const name of toolNamesFor(ctx)) {
      mcp.registerTool(name, { description: describe[name], inputSchema: shapes[name] }, async (args: unknown) => {
        let text: string;
        try {
          text = await handlers[name](ctx, args);
        } catch (e) {
          text = `Error: ${(e as Error).message}`;
        }
        return { content: [{ type: 'text' as const, text }], isError: text.startsWith('Error:') };
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void mcp.close(); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error('crew MCP request failed:', (e as Error).message);
      if (!res.headersSent) res.writeHead(500).end();
    }
  }
}
