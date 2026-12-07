import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addRoom, at, book, booking, startInstance, useService } from './helpers.js';

const service = useService();

const ROUNDS = 10;
const OUT_OF_SYNC = 'booking_participants p JOIN bookings b ON b.id = p.booking_id WHERE p.period <> b.period';

const statuses = (responses) => responses.map((r) => r.status).sort();

// ТЗ, п. 1
test('из двух параллельных броней одной комнаты проходит одна', async () => {
  const { first, second } = service;
  await addRoom(first, 'r1');

  for (let day = 0; day < ROUNDS; day++) {
    const responses = await Promise.all([
      first.post('/bookings', booking('r1', at(9, 0, day), at(10, 0, day), 'alice')),
      second.post('/bookings', booking('r1', at(9, 30, day), at(10, 30, day), 'bob')),
    ]);
    assert.deepEqual(statuses(responses), [201, 409]);
    assert.equal(responses.find((r) => r.status === 409).body.reason, 'room_busy');
  }

  assert.equal(await service.count('bookings'), ROUNDS);
  assert.equal(await service.count('booking_participants'), ROUNDS);
});

// ТЗ, п. 2
test('из двух параллельных броней с общим участником проходит одна', async () => {
  const { first, second } = service;
  await addRoom(first, 'r1');
  await addRoom(first, 'r2');

  for (let day = 0; day < ROUNDS; day++) {
    const responses = await Promise.all([
      first.post('/bookings', booking('r1', at(9, 0, day), at(10, 0, day), 'alice', 'bob')),
      second.post('/bookings', booking('r2', at(9, 30, day), at(10, 30, day), 'bob', 'carol')),
    ]);
    assert.deepEqual(statuses(responses), [201, 409]);
    assert.equal(responses.find((r) => r.status === 409).body.reason, 'participant_busy');
  }

  assert.equal(await service.count('bookings'), ROUNDS);
  assert.equal(await service.count('booking_participants'), 2 * ROUNDS);
});

test('серия повторяется каждые семь дней', async () => {
  const client = service.first;
  await addRoom(client, 'r1');

  const response = await client.post('/series', { ...booking('r1', at(9), at(10), 'bob', 'alice'), occurrences: 3 });

  assert.equal(response.status, 201, JSON.stringify(response.body));
  const series = response.body;
  assert.deepEqual(
    series.bookings.map((b) => [b.start, b.end]),
    [
      [at(9), at(10)],
      [at(9, 0, 7), at(10, 0, 7)],
      [at(9, 0, 14), at(10, 0, 14)],
    ],
  );
  for (const item of series.bookings) {
    assert.equal(item.series_id, series.series_id);
    assert.equal(item.room_id, 'r1');
    assert.deepEqual(item.participants, ['alice', 'bob']);
    assert.deepEqual((await client.get(`/bookings/${item.id}`)).body, item);
  }
});

// ТЗ, п. 3
for (const [name, blockerRoom, blockerParticipant] of [
  ['комната занята', 'r1', 'zoe'],
  ['участник занят', 'r2', 'alice'],
]) {
  test(`конфликт на последней встрече серии не сохраняет ничего (${name})`, async () => {
    const client = service.first;
    await addRoom(client, 'r1');
    await addRoom(client, 'r2');
    await book(client, blockerRoom, at(9, 30, 21), at(10, 30, 21), blockerParticipant);

    const response = await client.post('/series', { ...booking('r1', at(9), at(10), 'alice', 'bob'), occurrences: 4 });

    assert.equal(response.status, 409);
    assert.deepEqual(response.body.conflict, { start: at(9, 0, 21), end: at(10, 0, 21) });
    assert.ok(response.body.message.includes(at(9, 0, 21)));
    assert.equal(await service.count('bookings'), 1);
    assert.equal(await service.count('bookings WHERE series_id IS NOT NULL'), 0);
    assert.equal(await service.count('booking_participants'), 1);
  });
}

test('в серии может быть от 2 до 8 встреч', async () => {
  const client = service.first;
  await addRoom(client, 'r1');

  for (const occurrences of [1, 9]) {
    const response = await client.post('/series', { ...booking('r1', at(9), at(10), 'alice'), occurrences });
    assert.equal(response.status, 422);
  }
  assert.equal(await service.count('bookings'), 0);
});

test('перенос освобождает старое время и занимает новое', async () => {
  const client = service.first;
  await addRoom(client, 'r1');
  await addRoom(client, 'r2');
  const original = await book(client, 'r1', at(9), at(10), 'alice');

  const response = await client.patch(`/bookings/${original.id}`, {
    start: at(11),
    end: at(12),
    version: original.version,
  });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body, { ...original, start: at(11), end: at(12), version: original.version + 1 });
  assert.equal(await service.count(OUT_OF_SYNC), 0);
  await book(client, 'r1', at(9), at(10), 'alice');
  const busy = await client.post('/bookings', booking('r2', at(11), at(12), 'alice'));
  assert.equal(busy.status, 409);
});

// ТЗ, п. 5: перенос в занятое время
test('неудачный перенос не меняет исходную бронь', async () => {
  const client = service.first;
  await addRoom(client, 'r1');
  await addRoom(client, 'r2');
  const original = await book(client, 'r1', at(9), at(10), 'alice');
  await book(client, 'r1', at(11), at(12), 'bob');
  await book(client, 'r2', at(13), at(14), 'alice');
  const url = `/bookings/${original.id}`;

  for (const [start, end, reason] of [
    [at(11, 30), at(12, 30), 'room_busy'],
    [at(13), at(14), 'participant_busy'],
  ]) {
    const response = await client.patch(url, { start, end, version: original.version });

    assert.equal(response.status, 409);
    assert.equal(response.body.reason, reason);
    assert.deepEqual((await client.get(url)).body, original);
    assert.equal(await service.count(OUT_OF_SYNC), 0);
  }
});

// ТЗ, п. 5: два переноса с одной версией
test('из двух параллельных переносов с одной версией проходит один', async () => {
  const { first, second } = service;
  await addRoom(first, 'r1');
  let current = await book(first, 'r1', at(9), at(10), 'alice');
  const url = `/bookings/${current.id}`;

  for (let day = 1; day <= ROUNDS; day++) {
    const responses = await Promise.all([
      first.patch(url, { start: at(11, 0, day), end: at(12, 0, day), version: current.version }),
      second.patch(url, { start: at(15, 0, day), end: at(16, 0, day), version: current.version }),
    ]);
    assert.deepEqual(statuses(responses), [200, 409]);
    const winner = responses.find((r) => r.status === 200).body;
    assert.equal(responses.find((r) => r.status === 409).body.code, 'version_conflict');
    assert.equal(winner.version, current.version + 1);
    assert.deepEqual((await first.get(url)).body, winner);
    current = winner;
  }

  assert.equal(await service.count('bookings'), 1);
  assert.equal(await service.count(OUT_OF_SYNC), 0);
});

test('перенос с устаревшей версией отклоняется', async () => {
  const client = service.first;
  await addRoom(client, 'r1');
  const original = await book(client, 'r1', at(9), at(10), 'alice');
  const url = `/bookings/${original.id}`;
  const moved = await client.patch(url, { start: at(11), end: at(12), version: original.version });
  assert.equal(moved.status, 200);

  const stale = await client.patch(url, { start: at(13), end: at(14), version: original.version });

  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'version_conflict');
  assert.deepEqual((await client.get(url)).body, moved.body);
});

// ТЗ, п. 6
test('разные смещения дают один момент, встречи вплотную допускаются', async () => {
  const client = service.first;
  await addRoom(client, 'r1');
  const created = await book(client, 'r1', '2030-03-04T10:00:00+03:00', '2030-03-04T11:00:00+03:00', 'alice');
  assert.deepEqual([created.start, created.end], ['2030-03-04T07:00:00.000Z', '2030-03-04T08:00:00.000Z']);

  const sameTime = await client.post(
    '/bookings',
    booking('r1', '2030-03-04T12:45:00+05:45', '2030-03-04T13:45:00+05:45', 'bob'),
  );
  assert.equal(sameTime.status, 409);

  // 06:00-07:00 и 08:00-09:00 UTC: вплотную к первой встрече с обеих сторон
  await book(client, 'r1', '2030-03-04T01:00:00-05:00', '2030-03-04T02:00:00-05:00', 'alice');
  await book(client, 'r1', '2030-03-04T17:00:00+09:00', '2030-03-04T18:00:00+09:00', 'alice');
});

test('дата без смещения или несуществующая дата отклоняется', async () => {
  const client = service.first;
  await addRoom(client, 'r1');

  for (const start of ['2030-03-04T09:00:00', '2030-03-04', 1898845200, '2030-02-30T09:00:00Z']) {
    const response = await client.post('/bookings', booking('r1', start, at(10), 'alice'));
    assert.equal(response.status, 422, String(start));
    assert.equal(response.body.code, 'invalid_request');
    assert.match(response.body.message, /'start'/);
  }
});

test('конец встречи должен быть позже начала', async () => {
  const client = service.first;
  await addRoom(client, 'r1');

  const response = await client.post('/bookings', booking('r1', at(10), at(10), 'alice'));

  assert.equal(response.status, 422);
});

test('бронь несуществующей комнаты отклоняется', async () => {
  const response = await service.first.post('/bookings', booking('nowhere', at(9), at(10), 'alice'));

  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'room_not_found');
});

test('у каждой ошибки есть code и message', async () => {
  const client = service.first;
  await addRoom(client, 'r1');
  await book(client, 'r1', at(9), at(10), 'alice');

  const responses = await Promise.all([
    client.post('/bookings', booking('r1', at(9), at(10), 'bob')),
    client.post('/bookings', booking('r1', at(9), at(9), 'bob')),
    client.post('/rooms', { id: 'r1', capacity: 4 }),
    client.get('/bookings/00000000-0000-4000-8000-000000000000'),
    client.get('/no-such-route'),
  ]);

  assert.deepEqual(statuses(responses), [404, 404, 409, 409, 422]);
  for (const { body } of responses) {
    assert.equal(typeof body.code, 'string');
    assert.ok(body.message);
  }
});

test('отмена освобождает комнату и участников', async () => {
  const client = service.first;
  await addRoom(client, 'r1');
  const created = await book(client, 'r1', at(9), at(10), 'alice');
  const url = `/bookings/${created.id}`;

  assert.equal((await client.delete(url)).status, 204);

  assert.equal((await client.get(url)).status, 404);
  assert.equal((await client.delete(url)).status, 404);
  assert.equal(await service.count('booking_participants'), 0);
  await book(client, 'r1', at(9), at(10), 'alice');
});

test('запуск ещё одного экземпляра не трогает данные', async () => {
  await addRoom(service.first, 'r1');
  const created = await book(service.first, 'r1', at(9), at(10), 'alice');

  const restarted = await startInstance();
  try {
    assert.deepEqual((await restarted.get(`/bookings/${created.id}`)).body, created);
  } finally {
    await restarted.close();
  }
});
