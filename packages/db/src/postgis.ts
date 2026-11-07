/**
 * Where PostGIS lives, read from the database instead of assumed.
 *
 * xhost is moving PostGIS out of the schema it was installed in and into a
 * schema of its own, `postgis`. Every PostGIS name the code writes used to be
 * unqualified, so it resolved only while that schema sat on the role's default
 * search_path. Now the schema is read when a pool starts and every PostGIS
 * function, type and cast is written `"<schema>".ST_X(...)`, which resolves
 * whatever the search_path says, before the move and after it.
 *
 * Until the database has answered — or on a database without PostGIS — the
 * names stay unqualified, which is exactly how the code behaved before.
 *
 * This only reads pg_extension. It never creates, drops or moves the extension.
 */

export const POSTGIS_SCHEMA_SQL =
  "SELECT extnamespace::regnamespace::text AS schema FROM pg_extension WHERE extname = 'postgis'";

interface Queryable {
  query(text: string): Promise<{ rows: Array<{ schema?: string | null }> }>;
}

let qualifier = '';
let schemaName: string | null = null;

/** regnamespace::text quotes a name only when it needs quoting. */
function unquote(name: string): string {
  return name.length >= 2 && name.startsWith('"') && name.endsWith('"')
    ? name.slice(1, -1).replace(/""/g, '"')
    : name;
}

/** Record the schema PostGIS is in. `null` (no PostGIS) keeps the current one. */
export function setPostgisSchema(name: string | null | undefined): void {
  if (!name) return;
  const plain = unquote(String(name).trim());
  if (!plain) return;
  if (plain !== schemaName) console.log(`[info] PostGIS is in schema ${JSON.stringify(plain)}`);
  schemaName = plain;
  qualifier = `"${plain.replace(/"/g, '""')}".`;
}

/**
 * The prefix for a PostGIS name: `"postgis".` (with the trailing dot), or ''
 * until the schema is known. Write `${pgis()}ST_MakePoint(...)` and
 * `::${pgis()}geography`. Call it when the SQL is built, never at import.
 */
export function pgis(): string {
  return qualifier;
}

/** The schema PostGIS is in, or null if it has not been read (or is absent). */
export function postgisSchema(): string | null {
  return schemaName;
}

/** Ask the database where PostGIS lives. Never throws: a failed read keeps the current prefix. */
export async function readPostgisSchema(db: Queryable): Promise<string | null> {
  try {
    const { rows } = await db.query(POSTGIS_SCHEMA_SQL);
    setPostgisSchema(rows[0]?.schema ?? null);
  } catch (err) {
    console.error('[error] could not read where PostGIS lives:', (err as Error).message);
  }
  return schemaName;
}

/** Test hook: forget what was read. */
export function resetPostgisSchema(): void {
  qualifier = '';
  schemaName = null;
}
