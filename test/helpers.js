import assert from 'node:assert/strict';
import { after, before, beforeEach } from 'node:test';

import { buildApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';

// тесты чистят таблицы, поэтому пускаем их только на базу *_test
if (!process.env.PGDATABASE?.endsWith('_test')) {
  console.error("PGDATABASE должна указывать на отдельную базу, имя которой заканчивается на '_test'");
  process.exit(2);
}

export async function startInstance(poolConfig) {
  const pool = createPool(poolConfig);
  await migrate(pool);
  const app = buildApp(pool);
  const url = await app.listen({ host: '127.0.0.1', port: 0 });

  const send = async (method, path, body) => {
    const response = await fetch(url + path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  return {
    pool,
    get: (path) => send('GET', path),
    post: (path, body) => send('POST', path, body),
    patch: (path, body) => send('PATCH', path, body),
    delete: (path) => send('DELETE', path),
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

// два независимых экземпляра сервиса над одной базой
export function useService() {
  const service = {};
  before(async () => {
    [service.first, service.second] = await Promise.all([startInstance(), startInstance()]);
  });
  beforeEach(() => service.first.pool.query('TRUNCATE rooms, bookings, booking_participants'));
  after(() => Promise.all([service.first.close(), service.second.close()]));
  service.count = async (source) => {
    const { rows } = await service.first.pool.query(`SELECT count(*)::integer AS n FROM ${source}`);
    return rows[0].n;
  };
  return service;
}

// время относительно понедельника 2030-03-04 00:00 UTC
export function at(hours = 0, minutes = 0, days = 0) {
  return new Date(Date.UTC(2030, 2, 4 + days, hours, minutes)).toISOString();
}

export function booking(roomId, start, end, ...participants) {
  return { room_id: roomId, start, end, participants };
}

export async function addRoom(client, id, capacity = 4, equipment = []) {
  const response = await client.post('/rooms', { id, capacity, equipment });
  assert.equal(response.status, 201, JSON.stringify(response.body));
}

export async function book(client, roomId, start, end, ...participants) {
  const response = await client.post('/bookings', booking(roomId, start, end, ...participants));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}
