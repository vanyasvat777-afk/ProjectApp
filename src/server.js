import { buildApp } from './app.js';
import { createPool, migrate } from './db.js';

const pool = createPool();
await migrate(pool);

const app = buildApp(pool, { logger: true });
await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 8000) });

// PID 1 в контейнере сам по SIGTERM не завершается
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}
