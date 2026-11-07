import { ensurePostgisSchema } from '@ssil/db';
import { createApp } from './app.js';
import { bootstrap } from './bootstrap.js';
import { config } from './config.js';
import { kickBenchmarks } from './routes/benchmark.js';

const app = createApp();

// Read where PostGIS lives before the first request builds spatial SQL. It
// never throws; without an answer the names stay unqualified, as before.
await ensurePostgisSchema().catch((err: Error) => {
  console.error('[error] PostGIS schema not read at boot:', err.message);
});

// Bind 0.0.0.0: the health probe reaches the container from outside, so
// listening on localhost alone fails the deploy.
const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`[info] listening on 0.0.0.0:${config.port} (${config.env})`);
});

// Seeding runs after the socket is open, so a slow first load cannot make the
// platform's 120-second health check time out and roll the deploy back.
// After the migrations, so a benchmark interrupted by the last deploy resumes
// against a schema that has its tables.
bootstrap()
  .then(() => kickBenchmarks())
  .catch((err: Error) => {
    console.error('[error] bootstrap failed:', err.stack ?? err.message);
  });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`[info] ${signal} received, closing`);
    server.close(() => process.exit(0));
    // Do not let a hung keep-alive connection block redeployment forever.
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
