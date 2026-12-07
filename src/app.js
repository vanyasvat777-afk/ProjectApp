import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';

import * as db from './db.js';
import { ValidationError, parseBooking, parseMove, parseRoom, parseSearch, parseSeries } from './validation.js';

// не-UUID отсекаем до запроса, иначе PostgreSQL ответит ошибкой приведения типа
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const FOREIGN_KEY_VIOLATION = '23503';
const DEADLOCK_DETECTED = '40P01';
const NO_DATABASE = { code: 'database_unavailable', message: 'Нет связи с базой данных' };
const FASTIFY_ERRORS = {
  FST_ERR_CTP_INVALID_JSON_BODY: 'Тело запроса не является корректным JSON',
  FST_ERR_CTP_EMPTY_JSON_BODY: 'Тело запроса пустое, ожидается JSON',
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'Неподдерживаемый Content-Type, нужен application/json',
  FST_ERR_CTP_BODY_TOO_LARGE: 'Тело запроса слишком большое',
};

export function buildApp(pool, options = {}) {
  const app = Fastify(options);

  const sendError = (reply, status, code, message, extra) => reply.code(status).send({ code, message, ...extra });
  const bookingNotFound = (reply) => sendError(reply, 404, 'booking_not_found', 'Встреча не найдена');

  app.setNotFoundHandler((request, reply) => sendError(reply, 404, 'not_found', 'Маршрут не найден'));

  app.setErrorHandler(async (err, request, reply) => {
    if (err instanceof ValidationError) return sendError(reply, 422, 'invalid_request', err.message);
    if (err instanceof db.Conflict) {
      const who = err.reason === 'participant_busy' ? 'Один из участников занят' : 'Комната занята';
      const message = `${who} с ${err.start.toISOString()} по ${err.end.toISOString()}`;
      return sendError(reply, 409, 'booking_conflict', message, {
        reason: err.reason,
        conflict: { start: err.start, end: err.end },
      });
    }
    if (err instanceof db.VersionMismatch) {
      const message = 'Встречу уже изменил другой запрос. Получите её заново и повторите перенос';
      return sendError(reply, 409, 'version_conflict', message, { current_version: err.currentVersion });
    }
    if (err.code === FOREIGN_KEY_VIOLATION) return sendError(reply, 404, 'room_not_found', 'Комната не найдена');
    // повторы в db.js не помогли, пусть клиент повторит сам
    if (err.code === DEADLOCK_DETECTED) {
      reply.header('Retry-After', '1');
      return sendError(reply, 503, 'retry', 'Запрос столкнулся с параллельным, повторите его');
    }
    // ошибки самого Fastify, например невалидный JSON
    if (err.statusCode >= 400 && err.statusCode < 500) {
      return sendError(reply, err.statusCode, 'bad_request', FASTIFY_ERRORS[err.code] ?? 'Некорректный запрос');
    }
    request.log.error(err);
    // если база не отвечает, это её недоступность, а не сбой сервиса
    try {
      await db.ping(pool);
    } catch {
      return reply.code(503).send(NO_DATABASE);
    }
    return sendError(reply, 500, 'internal_error', 'Внутренняя ошибка сервиса');
  });

  app.get('/health', async (request, reply) => {
    try {
      await db.ping(pool);
    } catch (err) {
      request.log.warn(err, 'проверка связи с базой не прошла');
      return reply.code(503).send({ status: 'unavailable', ...NO_DATABASE });
    }
    return { status: 'ok' };
  });

  app.post('/rooms', async (request, reply) => {
    const room = parseRoom(request.body);
    if (!(await db.createRoom(pool, room))) {
      return sendError(reply, 409, 'room_exists', 'Комната с таким id уже существует');
    }
    return reply.code(201).send(room);
  });

  app.get('/rooms', () => db.listRooms(pool));

  app.post('/slots/search', async (request) => ({
    options: await db.findSlots(pool, parseSearch(request.body)),
  }));

  app.post('/bookings', async (request, reply) => {
    const { start, end, ...meeting } = parseBooking(request.body);
    const [booking] = await db.createBookings(pool, { ...meeting, slots: [{ start, end }] });
    return reply.code(201).send(booking);
  });

  app.post('/series', async (request, reply) => {
    const { start, end, occurrences, ...meeting } = parseSeries(request.body);
    const slots = Array.from({ length: occurrences }, (_, i) => ({
      start: new Date(start.getTime() + i * WEEK),
      end: new Date(end.getTime() + i * WEEK),
    }));
    const seriesId = randomUUID();
    const bookings = await db.createBookings(pool, { ...meeting, slots, seriesId });
    return reply.code(201).send({ series_id: seriesId, bookings });
  });

  app.get('/bookings/:id', async (request, reply) => {
    const { id } = request.params;
    const booking = UUID.test(id) ? await db.getBooking(pool, id) : null;
    return booking ?? bookingNotFound(reply);
  });

  app.patch('/bookings/:id', async (request, reply) => {
    const { id } = request.params;
    const move = parseMove(request.body);
    const booking = UUID.test(id) ? await db.moveBooking(pool, id, move) : null;
    return booking ?? bookingNotFound(reply);
  });

  app.delete('/bookings/:id', async (request, reply) => {
    const { id } = request.params;
    if (!UUID.test(id) || !(await db.deleteBooking(pool, id))) return bookingNotFound(reply);
    return reply.code(204).send();
  });

  return app;
}
