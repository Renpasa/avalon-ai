import { createServer as createViteServer } from 'vite';

const PORT = 3101;
const HOST = '127.0.0.1';

const vite = await createViteServer({
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
  logLevel: 'error',
});

let roomServer;

try {
  const { startRoomServer } = await vite.ssrLoadModule('/src/server/http.ts');
  roomServer = await startRoomServer({ port: PORT, host: HOST });
  console.log(`Avalon room server listening on ${roomServer.url}`);
} catch (error) {
  console.error('Failed to start the Avalon room server:', error);
  await vite.close();
  process.exit(1);
}

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await roomServer?.close();
  await vite.close();
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});
