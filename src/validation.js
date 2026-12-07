const DAY = 24 * 60 * 60 * 1000;
const MAX_SEARCH_DAYS = 366;
// смещение обязательно: Z или ±чч:мм
const DATETIME =
  /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export class ValidationError extends Error {}

function fail(message) {
  throw new ValidationError(message);
}

function fields(body, allowed) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) fail('Тело запроса должно быть JSON-объектом');
  const unknown = Object.keys(body).find((key) => !allowed.includes(key));
  if (unknown !== undefined) fail(`Неизвестное поле '${unknown}'`);
}

function id(value, name) {
  // text в PostgreSQL не хранит NUL
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 || value.includes('\0')) {
    fail(`Поле '${name}' должно быть строкой длиной от 1 до 200 символов`);
  }
  return value;
}

function idList(value, name, { min = 0, max }) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    fail(`Поле '${name}' должно быть списком, в котором от ${min} до ${max} строковых ID`);
  }
  // сортировка задаёт единый порядок вставки, иначе параллельные транзакции могут заблокировать друг друга
  return [...new Set(value.map((item) => id(item, name)))].sort();
}

function integer(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`Поле '${name}' должно быть целым числом от ${min} до ${max}`);
  }
  return value;
}

function instant(value, name) {
  const match = typeof value === 'string' ? DATETIME.exec(value) : null;
  if (!match) {
    fail(`Поле '${name}' должно быть датой ISO 8601 со смещением от UTC, например 2030-03-04T10:00:00+03:00`);
  }
  const [, year, month, day, hour, minute, second = '00', fraction = '', zone] = match;
  const millis = fraction.padEnd(3, '0');
  const wallClock = Date.UTC(+year, month - 1, +day, +hour, +minute, +second, +millis);
  // Date.UTC переносит 30 февраля на март, поэтому сверяем результат с исходной записью
  const written = `${year}-${month}-${day}T${hour}:${minute}:${second}.${millis}Z`;
  if (year < 1900 || year > 9000 || new Date(wallClock).toISOString() !== written) {
    fail(`Поле '${name}': такой даты не существует или год вне диапазона 1900-9000`);
  }
  const sign = zone[0] === '-' ? -1 : 1;
  const offsetMinutes = zone === 'Z' ? 0 : sign * (zone.slice(1, 3) * 60 + +zone.slice(4));
  return new Date(wallClock - offsetMinutes * 60_000);
}

function interval(body) {
  const start = instant(body.start, 'start');
  const end = instant(body.end, 'end');
  if (end <= start) fail("Поле 'end' должно быть позже 'start'");
  return { start, end };
}

export function parseRoom(body) {
  fields(body, ['id', 'capacity', 'equipment']);
  return {
    id: id(body.id, 'id'),
    capacity: integer(body.capacity, 'capacity', 1, 100_000),
    equipment: idList(body.equipment ?? [], 'equipment', { max: 50 }),
  };
}

export function parseSearch(body) {
  fields(body, ['from', 'to', 'duration_minutes', 'participants', 'min_capacity', 'equipment']);
  const from = instant(body.from, 'from');
  const to = instant(body.to, 'to');
  if (to <= from) fail("Поле 'to' должно быть позже 'from'");
  if (to - from > MAX_SEARCH_DAYS * DAY) fail(`Диапазон поиска не может превышать ${MAX_SEARCH_DAYS} дней`);
  return {
    from,
    to,
    durationMinutes: integer(body.duration_minutes, 'duration_minutes', 1, MAX_SEARCH_DAYS * 24 * 60),
    participants: idList(body.participants ?? [], 'participants', { max: 200 }),
    minCapacity: integer(body.min_capacity ?? 1, 'min_capacity', 1, 100_000),
    equipment: idList(body.equipment ?? [], 'equipment', { max: 50 }),
  };
}

function booking(body) {
  return {
    roomId: id(body.room_id, 'room_id'),
    participants: idList(body.participants, 'participants', { min: 1, max: 200 }),
    ...interval(body),
  };
}

export function parseBooking(body) {
  fields(body, ['room_id', 'start', 'end', 'participants']);
  return booking(body);
}

export function parseSeries(body) {
  fields(body, ['room_id', 'start', 'end', 'participants', 'occurrences']);
  const series = { ...booking(body), occurrences: integer(body.occurrences, 'occurrences', 2, 8) };
  if (series.end - series.start > 7 * DAY) fail('Встреча в серии не может быть длиннее 7 дней');
  return series;
}

export function parseMove(body) {
  fields(body, ['start', 'end', 'version', 'room_id']);
  return {
    ...interval(body),
    version: integer(body.version, 'version', 1, 2 ** 31 - 1),
    roomId: body.room_id == null ? null : id(body.room_id, 'room_id'),
  };
}
