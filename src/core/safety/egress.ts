import http from 'node:http';
import net from 'node:net';
import { PACKAGE_REGISTRIES } from './registries';

/**
 * Spec §30: hosts an OpenCode agent may reach. OpenCode itself, the main model providers' APIs, and package and
 * browser downloads. Never GitHub or any git host: a push can't leave the machine.
 */
const ALLOWED = [
  'opencode.ai', '*.opencode.ai', 'models.dev',
  'api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com', 'openrouter.ai', '*.openrouter.ai',
  'api.deepseek.com', 'api.mistral.ai', 'api.groq.com', 'api.x.ai', 'api.together.xyz', 'api.fireworks.ai', 'api.moonshot.ai',
  ...PACKAGE_REGISTRIES, 'cdn.playwright.dev', 'playwright.download.prss.microsoft.com',
];

export function allowedHost(host: string, list = ALLOWED): boolean {
  const h = host.toLowerCase();
  return list.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p));
}

/**
 * A local CONNECT proxy that tunnels only allowed hosts (spec §30). Sandboxed processes may connect only to localhost,
 * so this is their one way out. Plain HTTP requests are refused (the allowed hosts are all HTTPS).
 */
export class EgressProxy {
  private server: http.Server | null = null;
  private url: Promise<string> | null = null;
  /** Hosts refused so far (for messages), newest last. */
  readonly denied: string[] = [];

  constructor(private allow: (host: string) => boolean = allowedHost) {}

  start(): Promise<string> {
    this.url ??= new Promise((resolve, reject) => {
      const server = (this.server = http.createServer((_req, res) => { res.writeHead(403); res.end('Only HTTPS to allowed hosts.\n'); }));
      server.on('connect', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
        const [host, portText] = (req.url ?? '').split(':');
        const port = Number(portText) || 443;
        sock.on('error', () => sock.destroy());
        if (!host || !this.allow(host)) {
          this.denied.push(host);
          if (this.denied.length > 50) this.denied.shift();
          sock.end(`HTTP/1.1 403 Forbidden\r\n\r\nCrewroom: ${host} isn't an allowed host for agents.\r\n`);
          return;
        }
        const up = net.connect(port, host, () => {
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) up.write(head);
          up.pipe(sock);
          sock.pipe(up);
        });
        up.on('error', () => sock.destroy());
        sock.on('close', () => up.destroy());
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`));
    });
    return this.url;
  }

  stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    this.url = null;
    return new Promise((r) => (s ? s.close(() => r()) : r()));
  }
}
