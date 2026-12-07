import { readFileSync } from 'node:fs';

import pg from 'pg';

const ROOM_OVERLAP = 'bookings_room_no_overlap';
const PARTICIPANT_OVERLAP = 'booking_participants_no_overlap';
const EXCLUSION_VIOLATION = '23P01';
const DEADLOCK_DETECTED = '40P01';
const MAX_ATTEMPTS = 3;

// Интервалы полуоткрытые [start, end), поэтому встречи вплотную не пересекаются.
// booking_participants.period дублирует bookings.period: EXCLUDE не умеет смотреть в две таблицы.
const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS rooms (
    id        text COLLATE "C" PRIMARY KEY,
    capacity  integer NOT NULL CHECK (capacity > 0),
    equipment text[] NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS bookings (
    id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    series_id uuid,
    room_id   text COLLATE "C" NOT NULL REFERENCES rooms (id),
    period    tstzrange NOT NULL CHECK (NOT isempty(period)),
    version   integer NOT NULL DEFAULT 1,
    CONSTRAINT ${ROOM_OVERLAP} EXCLUDE USING gist (room_id WITH =, period WITH &&)
);

CREATE TABLE IF NOT EXISTS booking_participants (
    booking_id     uuid NOT NULL REFERENCES bookings (id) ON DELETE CASCADE,
    participant_id text COLLATE "C" NOT NULL,
    period         tstzrange NOT NULL,
    PRIMARY KEY (booking_id, participant_id),
    CONSTRAINT ${PARTICIPANT_OVERLAP} EXCLUDE USING gist (participant_id WITH =, period WITH &&)
);
`;

const BOOKING_BY_ID = `
SELECT b.id, b.series_id, b.room_id, lower(b.period) AS "start", upper(b.period) AS "end",
       ARRAY(SELECT p.participant_id FROM booking_participants p
             WHERE p.booking_id = b.id ORDER BY p.participant_id) AS participants,
       b.version
FROM bookings b
WHERE b.id = $1
`;


const SEARCH = `
SELECT r.id AS room_id, s.t AS "start", s.t + d.duration AS "end"
FROM generate_series($1::timestamptz, $2::timestamptz, interval '15 minutes') AS s(t)
CROSS JOIN (SELECT $3::integer * interval '1 minute' AS duration) d
CROSS JOIN rooms r
WHERE r.capacity >= $4::integer
  AND r.equipment @> $5::text[]
  AND NOT EXISTS (
        SELECT 1 FROM bookings b
        WHERE b.room_id = r.id AND b.period && tstzrange(s.t, s.t + d.duration))
  AND NOT EXISTS (
        SELECT 1 FROM booking_participants p
        WHERE p.participant_id = ANY($6::text[])
          AND p.period && tstzrange(s.t, s.t + d.duration))
ORDER BY s.t, r.capacity, r.id
LIMIT $7::integer
`;

const MAX_OPTIONS = 5;
const MINUTE = 60 * 1000;
const GRID = 15 * MINUTE;
const SEARCH_CHUNK = 7 * 24 * 60 * MINUTE;

export class Conflict extends Error {
  constructor(reason, start, end) {
    super(`конфликт брони (${reason}) с ${start.toISOString()} по ${end.toISOString()}`);
    this.reason = reason;
    this.start = start;
    this.end = end;
  }
}

export class VersionMismatch extends Error {
  constructor(currentVersion) {
    super('встречу уже изменил другой запрос');
    this.currentVersion = currentVersion;
  }
}

function asConflict(err, start, end) {
  if (err.code !== EXCLUSION_VIOLATION) return err;
  return new Conflict(err.constraint === PARTICIPANT_OVERLAP ? 'participant_busy' : 'room_busy', start, end);
}

// pg не знает про PGUSER_FILE и PGPASSWORD_FILE, читаем файлы сами
const secret = (name) => readFileSync(process.env[name], 'utf8').trim();

export function createPool(config = {}) {
  const pool = new pg.Pool({
    user: secret('PGUSER_FILE'),
    password: secret('PGPASSWORD_FILE'),
    max: 10,
    connectionTimeoutMillis: 3000,
    ...config,
  });
 
  pool.on('error', (err) => console.error(`обрыв простаивающего соединения с базой: ${err.message}`));
  return pool;
}

async function runOnce(pool, work) {
  const client = await pool.connect();
  // за выданным клиентом пул не следит: обрыв связи посреди транзакции иначе уронит процесс
  const ignore = () => {};
  client.on('error', ignore);
  let broken;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackError) => {
      broken = rollbackError;
    });
    throw err;
  } finally {
    client.removeListener('error', ignore);
    client.release(broken);
  }
}

async function transaction(pool, work) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runOnce(pool, work);
    } catch (err) {
      // Две одновременные пересекающиеся вставки могут ждать друг друга на проверке EXCLUDE.
      // При повторе победитель уже закоммичен, и мы получаем обычный конфликт.
      if (err.code !== DEADLOCK_DETECTED || attempt === MAX_ATTEMPTS) throw err;
    }
  }
}

export async function migrate(pool) {
  await transaction(pool, async (client) => {
    // чтобы два экземпляра при одновременном старте не столкнулись на CREATE ... IF NOT EXISTS
    await client.query('SELECT pg_advisory_xact_lock(727274)');
    await client.query(SCHEMA);
  });
}

export async function ping(pool) {
  // таймаут на стороне клиента: соединение может быть открыто, а база уже не отвечать
  await pool.query({ text: 'SELECT 1', query_timeout: 3000 });
}

export async function createRoom(pool, room) {
  const { rowCount } = await pool.query(
    'INSERT INTO rooms (id, capacity, equipment) VALUES ($1, $2, $3::text[]) ON CONFLICT (id) DO NOTHING',
    [room.id, room.capacity, room.equipment],
  );
  return rowCount === 1;
}

export async function listRooms(pool) {
  const { rows } = await pool.query('SELECT id, capacity, equipment FROM rooms ORDER BY id');
  return rows;
}

export async function findSlots(pool, { from, to, durationMinutes, participants, minCapacity, equipment }) {
  // встреча должна целиком помещаться в диапазон
  const last = to.getTime() - durationMinutes * MINUTE;
  let first = Math.ceil(from.getTime() / GRID) * GRID;
  const options = [];
  // идём по неделе за запрос, чтобы не перебирать весь диапазон, когда пять вариантов есть сразу
  while (first <= last && options.length < MAX_OPTIONS) {
    const { rows } = await pool.query(SEARCH, [
      new Date(first),
      new Date(Math.min(last, first + SEARCH_CHUNK - GRID)),
      durationMinutes,
      minCapacity,
      equipment,
      participants,
      MAX_OPTIONS - options.length,
    ]);
    options.push(...rows);
    first += SEARCH_CHUNK;
  }
  return options;
}

// Занятость заранее не проверяем: вставляем и ловим нарушение EXCLUDE.
// Вся серия идёт одной транзакцией, первый конфликт откатывает её целиком.
export function createBookings(pool, { roomId, participants, slots, seriesId = null }) {
  return transaction(pool, async (client) => {
    const created = [];
    for (const { start, end } of slots) {
      try {
        const inserted = await client.query(
          `INSERT INTO bookings (series_id, room_id, period)
           VALUES ($1::uuid, $2, tstzrange($3::timestamptz, $4::timestamptz)) RETURNING id`,
          [seriesId, roomId, start, end],
        );
        const { id } = inserted.rows[0];
        await client.query(
          `INSERT INTO booking_participants (booking_id, participant_id, period)
           SELECT $1::uuid, p, tstzrange($2::timestamptz, $3::timestamptz) FROM unnest($4::text[]) AS p`,
          [id, start, end, participants],
        );
        created.push({ id, series_id: seriesId, room_id: roomId, start, end, participants, version: 1 });
      } catch (err) {
        throw asConflict(err, start, end);
      }
    }
    return created;
  });
}

export async function getBooking(pool, id) {
  const { rows } = await pool.query(BOOKING_BY_ID, [id]);
  return rows[0] ?? null;
}

export function moveBooking(pool, id, { start, end, version, roomId }) {
  return transaction(pool, async (client) => {
    try {
      // параллельный перенос ждёт блокировку строки, после коммита видит новую версию и ничего не обновляет
      const updated = await client.query(
        `UPDATE bookings
         SET period = tstzrange($1::timestamptz, $2::timestamptz), room_id = COALESCE($3::text, room_id),
             version = version + 1
         WHERE id = $4 AND version = $5`,
        [start, end, roomId, id, version],
      );
      if (updated.rowCount === 0) {
        const current = await client.query('SELECT version FROM bookings WHERE id = $1', [id]);
        if (current.rowCount === 0) return null;
        throw new VersionMismatch(current.rows[0].version);
      }
      await client.query(
        'UPDATE booking_participants SET period = tstzrange($1::timestamptz, $2::timestamptz) WHERE booking_id = $3',
        [start, end, id],
      );
    } catch (err) {
      throw asConflict(err, start, end);
    }
    const { rows } = await client.query(BOOKING_BY_ID, [id]);
    return rows[0];
  });
}

export async function deleteBooking(pool, id) {
  const { rowCount } = await pool.query('DELETE FROM bookings WHERE id = $1', [id]);
  return rowCount === 1;
}
