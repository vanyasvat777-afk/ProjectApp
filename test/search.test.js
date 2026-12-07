import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addRoom, at, book, useService } from './helpers.js';

const service = useService();

const option = (roomId, start, end) => ({ room_id: roomId, start, end });

async function search(client, fields = {}) {
  const response = await client.post('/slots/search', { from: at(9), to: at(18), duration_minutes: 60, ...fields });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.options;
}

test('варианты идут по времени, затем по вместимости, затем по id', async () => {
  const client = service.first;
  for (const [id, capacity] of [['b', 4], ['a', 4], ['big', 10], ['small', 2], ['tiny', 1]]) {
    await addRoom(client, id, capacity);
  }

  const options = await search(client, { min_capacity: 2, duration_minutes: 30 });

  assert.deepEqual(options, [
    option('small', at(9), at(9, 30)),
    option('a', at(9), at(9, 30)),
    option('b', at(9), at(9, 30)),
    option('big', at(9), at(9, 30)),
    option('small', at(9, 15), at(9, 45)),
  ]);
});

test('начало попадает на 15-минутную сетку UTC, встреча помещается в диапазон', async () => {
  const client = service.first;
  await addRoom(client, 'r1');

  // 14:52+05:45 = 09:07 UTC; последнее начало, при котором 45 минут влезают до 11:00, это 10:15
  const options = await search(client, { from: '2030-03-04T14:52:00+05:45', to: at(11), duration_minutes: 45 });

  assert.deepEqual(
    options.map((o) => o.start),
    [at(9, 15), at(9, 30), at(9, 45), at(10), at(10, 15)],
  );
  assert.equal(options.at(-1).end, at(11));
  assert.deepEqual(await search(client, { from: at(9, 7), to: at(9, 59), duration_minutes: 45 }), []);
});

test('занятые комнаты и участники пропускаются', async () => {
  const client = service.first;
  await addRoom(client, 'r1', 4);
  await addRoom(client, 'r2', 8);
  await book(client, 'r1', at(9), at(10), 'zoe');
  await book(client, 'r2', at(10), at(11), 'alice');

  const options = await search(client, { participants: ['alice', 'bob'], to: at(12) });

  assert.deepEqual(options, [
    option('r2', at(9), at(10)),
    option('r1', at(11), at(12)),
    option('r2', at(11), at(12)),
  ]);
});

test('фильтры по вместимости и оборудованию', async () => {
  const client = service.first;
  await addRoom(client, 'plain', 10);
  await addRoom(client, 'video', 6, ['projector', 'video']);
  await addRoom(client, 'small', 2, ['projector', 'video', 'whiteboard']);

  const options = await search(client, { min_capacity: 4, equipment: ['video', 'projector'], to: at(10) });

  assert.deepEqual(options, [option('video', at(9), at(10))]);
  assert.deepEqual(await search(client, { equipment: ['hologram'] }), []);
});

test('поиск ничего не бронирует', async () => {
  const client = service.first;
  await addRoom(client, 'r1');

  const first = await search(client, { participants: ['alice'] });
  const second = await search(client, { participants: ['alice'] });

  assert.deepEqual(first, second);
  assert.equal(first.length, 5);
  assert.equal(await service.count('bookings'), 0);
  assert.equal(await service.count('booking_participants'), 0);
});

test('поиск по длинному диапазону доходит до первого свободного окна', async () => {
  const client = service.first;
  await addRoom(client, 'r1');
  await book(client, 'r1', at(0), at(0, 0, 10), 'zoe');

  const options = await search(client, { from: at(0), to: at(0, 0, 30), participants: ['alice'] });

  assert.equal(options.length, 5);
  assert.deepEqual(options[0], option('r1', at(0, 0, 10), at(1, 0, 10)));
});

// ТЗ, п. 4
test('окно, занятое другим клиентом после поиска, забронировать нельзя', async () => {
  const { first: searcher, second: rival } = service;
  await addRoom(searcher, 'r1');
  const [slot] = await search(searcher, { participants: ['alice'] });

  await book(rival, slot.room_id, slot.start, slot.end, 'bob');
  const response = await searcher.post('/bookings', { ...slot, participants: ['alice'] });

  assert.equal(response.status, 409);
  assert.equal(response.body.reason, 'room_busy');
  const later = await search(searcher, { participants: ['alice'] });
  assert.ok(!later.some((o) => o.start === slot.start));
});

test('неверный запрос поиска отклоняется', async () => {
  for (const fields of [
    { from: '2030-03-04T09:00:00' },
    { to: at(9) },
    { duration_minutes: 0 },
    { to: at(0, 0, 400) },
    { capacity: 4 },
  ]) {
    const response = await service.first.post('/slots/search', {
      from: at(9),
      to: at(18),
      duration_minutes: 60,
      ...fields,
    });
    assert.equal(response.status, 422, JSON.stringify(fields));
  }
});
