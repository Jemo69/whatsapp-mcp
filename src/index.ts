import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createWhatsAppBridge, type WhatsAppBridge } from './whatsapp.js';
import { registerWhatsAppTools } from './mcp.js';

const PORT = Number(process.env.PORT ?? process.env.MCP_PORT ?? 8080);
const HOST = process.env.HOST ?? '127.0.0.1';
const SERVER_NAME = 'whatsapp-mcp';
const SERVER_VERSION = '0.1.0';

interface McpSession {
  sid: string | undefined;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

const sessions = new Map<string, McpSession>();

async function createMcpSession(bridge: WhatsAppBridge): Promise<McpSession> {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerWhatsAppTools(server, bridge);
  const entry = {} as McpSession;
  entry.sid = undefined;
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
    onsessioninitialized: (sessionId: string) => {
      entry.sid = sessionId;
      sessions.set(sessionId, entry);
    },
    onsessionclosed: (sessionId: string) => {
      sessions.delete(sessionId);
    },
  });
  entry.server = server;
  entry.transport = transport;
  transport.onclose = () => {
    if (entry.sid) sessions.delete(entry.sid);
  };
  await server.connect(transport);
  return entry;
}

function sessionIdOf(req: IncomingMessage): string | undefined {
  const header = req.headers['mcp-session-id'];
  if (Array.isArray(header)) return header[0];
  return header;
}

async function handleMcpHttp(bridge: WhatsAppBridge, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const sessionId = sessionIdOf(req);
  const entry = sessionId ? sessions.get(sessionId) : undefined;
  try {
    if (!entry) {
      const created = await createMcpSession(bridge);
      await created.transport.handleRequest(req, res);
      return;
    }
    await entry.transport.handleRequest(req, res);
  } catch (err) {
    console.error('[whatsapp-mcp:http] error handling request', err);
    if (!res.headersSent) res.writeHead(500).end(String(err));
    else res.end();
  }
}

async function main(): Promise<void> {
  const bridge = await createWhatsAppBridge(process.env.AUTH_DIR ?? './auth');

  const stdioServer = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerWhatsAppTools(stdioServer, bridge);
  const stdioTransport = new StdioServerTransport();
  stdioTransport.onclose = () => {};
  await stdioServer.connect(stdioTransport);

  const http = createServer((req, res) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = '/';
    }
    if (pathname !== '/mcp') {
      res.writeHead(404).end('Not Found');
      return;
    }
    handleMcpHttp(bridge, req, res).catch((err: unknown) => {
      console.error('[whatsapp-mcp:http] error handling request', err);
      if (!res.headersSent) res.writeHead(500).end(String(err));
      else res.end();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      http.listen(PORT, HOST, resolve);
      http.once('error', reject);
    });
    console.error(`[whatsapp-mcp] MCP server ready (stdio + streamable http on http://${HOST}:${PORT}/mcp)`);
  } catch (err) {
    console.error(`[whatsapp-mcp] streamable http listener not started: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.error(`[whatsapp-mcp] WhatsApp bridge starting with auth folder ${bridge.authFolder}`);
}

main().catch((err: unknown) => {
  console.error('[whatsapp-mcp] fatal error', err);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    console.error(`[whatsapp-mcp] received ${signal}, shutting down`);
    process.exit(0);
  });
}
