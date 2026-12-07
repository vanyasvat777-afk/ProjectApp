import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';

import { startInstance } from './helpers.js';

function startProxy(port = 0) {
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(process.env.PGPORT ?? 5432), process.env.PGHOST ?? 'localhost');
    for (const [socket, peer] of [[client, upstream], [upstream, client]]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        sockets.delete(socket);
        peer.destroy();
      });
      socket.pipe(peer);
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        stop: () => {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(done));
        },
      });
    });
  });
}

test('при потере базы сервис отвечает 503 и восстанавливается сам', async () => {
  let proxy = await startProxy();
  const service = await startInstance({ host: '127.0.0.1', port: proxy.port });
  try {
    assert.deepEqual(await service.get('/health'), { status: 200, body: { status: 'ok' } });

    await proxy.stop();
    for (const path of ['/health', '/rooms']) {
      const response = await service.get(path);
      assert.equal(response.status, 503, path);
      assert.equal(response.body.code, 'database_unavailable', path);
      assert.ok(response.body.message, path);
    }

    proxy = await startProxy(proxy.port);
    assert.equal((await service.get('/health')).status, 200);
    assert.equal((await service.get('/rooms')).status, 200);
  } finally {
    await proxy.stop();
    await service.close();
  }
});
