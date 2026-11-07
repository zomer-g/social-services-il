import pg from 'pg';
import { readPostgisSchema } from './postgis.js';

const { Pool } = pg;

/**
 * Postgres numerics arrive as strings by default so that arbitrary precision
 * survives the wire. Every numeric in this schema is a count, a score or a
 * coordinate, all of which fit a double comfortably.
 */
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v))); // int8

let pool: pg.Pool | undefined;
let postgisRead: Promise<unknown> = Promise.resolve();

/**
 * TLS is opt-in via the connection string, because the database the platform
 * provisions sits on a private per-channel network and speaks plaintext —
 * asking it for SSL fails the connection outright. A managed database reached
 * over the open internet says `sslmode=require` in its URL and gets TLS.
 */
function sslOption(connectionString: string): pg.PoolConfig['ssl'] {
  const mode = new URL(connectionString).searchParams.get('sslmode');
  if (!mode || mode === 'disable' || mode === 'allow' || mode === 'prefer') return false;
  // Providers front Postgres with certificates that do not chain to a public
  // root, so verification is relaxed while the transport stays encrypted.
  return { rejectUnauthorized: mode === 'verify-full' };
}

export function getPool(): pg.Pool {
  if (pool) return pool;
  const connectionString = process.env['DATABASE_URL'];
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  pool = new Pool({
    connectionString,
    // The host gives each channel its own small Postgres; a modest ceiling
    // keeps a burst of API traffic from exhausting it.
    max: Number(process.env['PG_POOL_MAX'] ?? 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: sslOption(connectionString),
  });
  pool.on('error', (err) => console.error('[error] idle postgres client:', err.message));
  // Where PostGIS lives is read when the pool starts, and again on every new
  // connection, so a move of the extension (xhost is moving it from its old
  // schema to `postgis`) is picked up without a restart. See postgis.ts.
  pool.on('connect', (client) => {
    void readPostgisSchema(client);
  });
  postgisRead = readPostgisSchema(pool);
  return pool;
}

/**
 * Resolves once the pool has read where PostGIS lives. The server awaits it
 * before it listens, so no request builds SQL with the schema still unknown.
 */
export async function ensurePostgisSchema(): Promise<void> {
  getPool();
  await postgisRead;
}

/**
 * One unpooled connection to the Postgres server itself, for work that keeps
 * session state across transactions, such as the migration advisory lock.
 * DATABASE_URL can go through a transaction-mode pooler, which may run each
 * transaction on a different server connection; DATABASE_URL_DIRECT never
 * does. It is unset in local development, where DATABASE_URL is already
 * direct. The caller ends the client.
 */
export async function connectDirect(): Promise<pg.Client> {
  const connectionString = process.env['DATABASE_URL_DIRECT'] || process.env['DATABASE_URL'];
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    ssl: sslOption(connectionString),
  });
  client.on('error', (err) => console.error('[error] direct postgres client:', err.message));
  await client.connect();
  return client;
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: readonly unknown[] = [],
): Promise<pg.QueryResult<T>> {
  return getPool().query<T>(text, params as unknown[]);
}

/** Runs `fn` inside a transaction, rolling back on any throw. */
export async function transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  await pool?.end();
  pool = undefined;
  postgisRead = Promise.resolve();
}
