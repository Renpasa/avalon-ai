import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRoomStore, RoomError, type RoomStore } from './room';

const BODY_LIMIT_BYTES = 16 * 1024;
const DEFAULT_PORT = 3101;
const DEFAULT_HOST = '127.0.0.1';

const ALLOWED_ORIGINS: Record<string, true> = Object.fromEntries(
  ['127.0.0.1', 'localhost'].flatMap((host) =>
    [5173, 5174, 5175, 5176].map((port) => [`http://${host}:${port}`, true as const])
  )
);

const LOOPBACK_HOSTS: Record<string, true> = {
  '127.0.0.1': true,
  localhost: true,
  '::1': true,
};

interface JsonRequest {
  [key: string]: unknown;
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && ALLOWED_ORIGINS[origin]) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

async function readJson(req: IncomingMessage): Promise<JsonRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > BODY_LIMIT_BYTES) {
        reject(new RoomError(400, 'BODY_TOO_LARGE', 'Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new RoomError(400, 'MALFORMED_JSON', 'A JSON object is required'));
          return;
        }
        resolve(parsed as JsonRequest);
      } catch {
        reject(new RoomError(400, 'MALFORMED_JSON', 'Request body is not valid JSON'));
      }
    });
    req.on('error', () => {
      reject(new RoomError(400, 'MALFORMED_JSON', 'Request body could not be read'));
    });
  });
}

function segment(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new RoomError(400, 'INVALID_SEAT', 'A canonical seat id is required');
  }
  return parsed;
}

/**
 * Build the JSON handler. The handler only translates HTTP into store
 * commands; all match authority stays in the room store and engine.
 */
export function createRoomRequestHandler(store: RoomStore) {
  return async function roomRequestHandler(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);

      if (parts[0] !== 'api' || parts[1] !== 'rooms') {
        sendError(res, 404, 'NOT_FOUND', 'Route not found');
        return;
      }

      if (parts.length === 2 && req.method === 'POST') {
        const body = await readJson(req);
        if (
          body.mode !== undefined &&
          body.mode !== 'classic' &&
          body.mode !== 'expedition'
        ) {
          throw new RoomError(400, 'INVALID_MODE', 'Classic and expedition modes are supported');
        }
        const created = await store.createRoom({
          name: typeof body.name === 'string' ? body.name : '',
          mode: body.mode,
          seats: typeof body.seats === 'number' ? body.seats : undefined,
        });
        sendJson(res, 201, created);
        return;
      }

      const idOrCode = decodeURIComponent(parts[2] ?? '');
      if (!idOrCode) {
        sendError(res, 404, 'NOT_FOUND', 'Room not found');
        return;
      }

      if (parts.length === 4 && parts[3] === 'join' && req.method === 'POST') {
        const body = await readJson(req);
        const joined = await store.joinRoom(idOrCode, {
          name: typeof body.name === 'string' ? body.name : '',
        });
        sendJson(res, 200, joined);
        return;
      }

      if (parts.length === 4 && parts[3] === 'snapshot' && req.method === 'GET') {
        const snapshot = await store.getSnapshot(
          idOrCode,
          segment(url.searchParams.get('seat')),
          url.searchParams.get('token') ?? ''
        );
        sendJson(res, 200, snapshot);
        return;
      }

      if (parts.length === 4 && parts[3] === 'ready' && req.method === 'POST') {
        const body = await readJson(req);
        const snapshot = await store.setReady(
          idOrCode,
          segment(body.seat),
          typeof body.token === 'string' ? body.token : '',
          typeof body.ready === 'boolean' ? body.ready : undefined
        );
        sendJson(res, 200, snapshot);
        return;
      }

      if (parts.length === 4 && parts[3] === 'start' && req.method === 'POST') {
        const body = await readJson(req);
        const snapshot = await store.startRoom(
          idOrCode,
          segment(body.seat),
          typeof body.token === 'string' ? body.token : ''
        );
        sendJson(res, 200, snapshot);
        return;
      }

      if (parts.length === 4 && parts[3] === 'action' && req.method === 'POST') {
        const body = await readJson(req);
        const snapshot = await store.act(idOrCode, {
          seat: segment(body.seat),
          token: typeof body.token === 'string' ? body.token : '',
          expectedRevision:
            typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
          actionId: typeof body.actionId === 'string' ? body.actionId : '',
          type: typeof body.type === 'string' ? body.type : '',
          payload: body.payload,
        });
        sendJson(res, 200, snapshot);
        return;
      }

      if (parts.length === 4 && parts[3] === 'replay' && req.method === 'POST') {
        const body = await readJson(req);
        const snapshot = await store.replay(
          idOrCode,
          segment(body.seat),
          typeof body.token === 'string' ? body.token : ''
        );
        sendJson(res, 200, snapshot);
        return;
      }

      if (parts.length === 4 && parts[3] === 'leave' && req.method === 'POST') {
        const body = await readJson(req);
        const result = await store.leave(
          idOrCode,
          segment(body.seat),
          typeof body.token === 'string' ? body.token : ''
        );
        sendJson(res, 200, result);
        return;
      }

      sendError(res, 404, 'NOT_FOUND', 'Route not found');
    } catch (error) {
      if (error instanceof RoomError) {
        sendError(res, error.status, error.code, error.message);
        return;
      }
      sendError(res, 500, 'INTERNAL', 'Unexpected server error');
    }
  };
}

export interface RoomServer {
  port: number;
  url: string;
  close: () => Promise<void>;
}

export interface StartRoomServerOptions {
  port?: number;
  host?: string;
  store?: RoomStore;
}

/** Start the loopback-only room server. Public binds are refused. */
export async function startRoomServer(
  options: StartRoomServerOptions = {}
): Promise<RoomServer> {
  const host = options.host ?? DEFAULT_HOST;
  if (!LOOPBACK_HOSTS[host]) {
    throw new Error('The room server only binds to a loopback host');
  }
  const handler = createRoomRequestHandler(options.store ?? createRoomStore());
  const server = createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? DEFAULT_PORT, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  const port = address?.port ?? options.port ?? DEFAULT_PORT;

  return {
    port,
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
