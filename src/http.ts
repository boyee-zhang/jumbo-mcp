#!/usr/bin/env node
/**
 * HTTP entry point (MCP Streamable HTTP), for an agent that cannot start this server as a local
 * process, e.g. one running on another machine and reaching this one over a private network.
 *
 *   JUMBO_MCP_TOKEN=<long random secret> node dist/http.js [port]
 *
 * - Binds 127.0.0.1 by default (JUMBO_MCP_HOST to change). Put a private network or reverse proxy
 *   in front of it (e.g. `tailscale serve`) instead of exposing the port.
 * - Every request except GET /healthz needs `Authorization: Bearer <token>`.
 * - Stateless: each request gets a fresh MCP server; all share one Jumbo client, so the
 *   in-memory cache works across requests and clients.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { JumboClient } from './client.js';
import { createServer } from './server.js';

const MIN_TOKEN_LENGTH = 24;
const MAX_BODY_BYTES = 1_000_000;

const token = process.env.JUMBO_MCP_TOKEN ?? '';
if (token.length < MIN_TOKEN_LENGTH) {
  console.error(
    `JUMBO_MCP_TOKEN must be set to a secret of at least ${MIN_TOKEN_LENGTH} characters.\n` +
      'Generate one with: openssl rand -hex 32',
  );
  process.exit(1);
}
const tokenDigest = createHash('sha256').update(token).digest();

const port = Number(process.argv[2] ?? process.env.JUMBO_MCP_PORT ?? 8787);
const host = process.env.JUMBO_MCP_HOST ?? '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`Invalid port: ${process.argv[2]}`);
  process.exit(1);
}

const jumbo = new JumboClient();

/** Constant-time comparison of the bearer token. */
function authorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  const given = createHash('sha256').update(match[1]!.trim()).digest();
  return timingSafeEqual(given, tokenDigest);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Body is not valid JSON'), { status: 400 });
  }
}

const server = createHttpServer(async (req, res) => {
  const started = Date.now();
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  res.on('finish', () => console.error(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`));

  try {
    if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
    if (path !== '/mcp' && path !== '/') return send(res, 404, { error: 'Not found. The MCP endpoint is /mcp.' });
    if (!authorized(req)) {
      return send(res, 401, { error: 'Missing or invalid bearer token.' }, { 'WWW-Authenticate': 'Bearer' });
    }
    // Stateless server: no SSE stream to resume and no session to delete.
    if (req.method !== 'POST') return send(res, 405, { error: 'Use POST.' }, { Allow: 'POST' });

    const body = await readJson(req);
    const mcp = createServer(jumbo);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Internal error' : (error as Error).message });
    if (status === 500) console.error(error);
  }
});

server.listen(port, host, () => {
  console.error(`jumbo-mcp HTTP listening on http://${host}:${port}/mcp (bearer token required)`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
