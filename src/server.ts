/** Read-only local dashboard and JSON API. There are no routes that change data. */
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Config } from './config.js';
import { UserError, errorCode, errorMessage } from './errors.js';
import { readStatus } from './status.js';
import type { EventStore } from './store.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_PAGE = 200;

const publicFile = (name: string) => readFileSync(new URL(`../../public/${name}`, import.meta.url));

const HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function hostName(header: string | undefined): string | null {
  try {
    return new URL(`http://${header}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return null;
  }
}

function pageNumber(value: string | null, fallback: number, max: number): number | null {
  if (value === null) return fallback;
  return /^\d{1,9}$/.test(value) ? Math.min(Number(value), max) : null;
}

export function createDashboard(config: Config, store: EventStore): Server {
  const assets = new Map([
    ['/', { type: 'text/html; charset=utf-8', body: publicFile('index.html') }],
    ['/app.js', { type: 'text/javascript; charset=utf-8', body: publicFile('app.js') }],
    ['/style.css', { type: 'text/css; charset=utf-8', body: publicFile('style.css') }],
  ]);
  const allowedHosts = new Set([
    ...LOOPBACK,
    config.server.host.toLowerCase(),
    ...config.server.allowedHosts.map((host) => host.toLowerCase()),
  ]);
  const startedAt = Date.now();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    // Without this check, a website could point its own domain at 127.0.0.1 and read events.
    const host = hostName(req.headers.host);
    if (host === null || !allowedHosts.has(host)) {
      return json(403, { error: 'Host not allowed. Add it to server.allowedHosts if you trust it.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return json(405, { error: 'This server is read-only' });
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const asset = assets.get(url.pathname);
    if (asset) {
      res.writeHead(200, { ...HEADERS, 'Content-Type': asset.type });
      res.end(asset.body);
      return;
    }

    if (url.pathname === '/health') {
      const watcher = readStatus(config.dataDir);
      try {
        const events = store.list();
        const disk = await statfs(config.dataDir).catch(() => null);
        return json(200, {
          status: 'ok',
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          events: events.length,
          lastEventAt: events[0]?.timestamp ?? null,
          diskFreeBytes: disk ? disk.bavail * disk.bsize : null,
          watcher,
        });
      } catch (error) {
        return json(503, { status: 'error', error: errorMessage(error), watcher });
      }
    }

    if (url.pathname === '/api/events') {
      const limit = pageNumber(url.searchParams.get('limit'), 48, MAX_PAGE);
      const offset = pageNumber(url.searchParams.get('offset'), 0, Number.MAX_SAFE_INTEGER);
      if (limit === null || offset === null) {
        return json(400, { error: 'limit and offset must be whole numbers' });
      }
      const all = store.list();
      const events = all.slice(offset, offset + limit).map((event) => ({
        id: event.id,
        timestamp: event.timestamp,
        source: event.source,
        sourceOffsetMs: event.sourceOffsetMs,
        score: event.score,
        frames: event.frames.map(({ role }) => ({
          role,
          url: `/api/events/${encodeURIComponent(event.id)}/${role}.png`,
        })),
      }));
      return json(200, { total: all.length, events });
    }

    const match = /^\/api\/events\/([\w-]+)\/(trigger|previous)\.png$/.exec(url.pathname);
    if (match) {
      const event = store.list().find(({ id }) => id === match[1]);
      const frame = event?.frames.find(({ role }) => role === match[2]);
      const file = frame && store.resolveFrame(frame);
      const info = file && statSync(file, { throwIfNoEntry: false });
      if (file && info) {
        res.writeHead(200, {
          ...HEADERS,
          'Cache-Control': 'private, max-age=3600',
          'Content-Type': 'image/png',
          'Content-Length': info.size,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        createReadStream(file).on('error', () => res.destroy()).pipe(res);
        return;
      }
    }
    json(404, { error: 'Not found' });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`Request failed: ${errorMessage(error)}`);
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(500, HEADERS).end();
      }
    });
  });
}

/** Start listening. Resolves with the address once the port is open. */
export async function startServer(server: Server, config: Config): Promise<string> {
  const { host, port, allowNonLoopback } = config.server;
  if (!LOOPBACK.has(host) && !allowNonLoopback) {
    throw new UserError(
      `Refusing to listen on ${host}: the dashboard has no login. Keep 127.0.0.1 and use a VPN ` +
        '(see the README), or set server.allowNonLoopback to true if you accept the risk.',
      2,
    );
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error) => {
      reject(
        errorCode(error) === 'EADDRINUSE'
          ? new UserError(`Port ${port} is already in use. Choose another with --port.`)
          : error,
      );
    });
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}`;
}
