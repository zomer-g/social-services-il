import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  POSTGIS_SCHEMA_SQL,
  pgis,
  postgisSchema,
  readPostgisSchema,
  resetPostgisSchema,
} from './postgis.js';

const db = (schema: string | null, fail = false) => ({
  sql: [] as string[],
  async query(text: string) {
    this.sql.push(text);
    if (fail) throw new Error('no catalog');
    return { rows: schema === null ? [] : [{ schema }] };
  },
});

describe('where PostGIS lives', () => {
  afterEach(() => resetPostgisSchema());

  it('stays unqualified until the database answers', () => {
    assert.equal(pgis(), '');
    assert.equal(postgisSchema(), null);
  });

  it('reads the schema from pg_extension', async () => {
    const conn = db('postgis');
    assert.equal(await readPostgisSchema(conn), 'postgis');
    assert.deepEqual(conn.sql, [POSTGIS_SCHEMA_SQL]);
    assert.match(POSTGIS_SCHEMA_SQL, /extnamespace::regnamespace::text/);
    assert.equal(pgis(), '"postgis".');
  });

  it('keeps working in the old layout', async () => {
    await readPostgisSchema(db('extensions'));
    assert.equal(pgis(), '"extensions".');
  });

  it('keeps the last answer when PostGIS is absent or the read fails', async () => {
    await readPostgisSchema(db('postgis'));
    await readPostgisSchema(db(null));
    await readPostgisSchema(db('x', true));
    assert.equal(pgis(), '"postgis".');
  });

  it('unquotes a name regnamespace had to quote', async () => {
    await readPostgisSchema(db('"Geo ""X"""'));
    assert.equal(postgisSchema(), 'Geo "X"');
    assert.equal(pgis(), '"Geo ""X""".');
  });
});

describe('no unqualified PostGIS name is left in the SQL the code builds', () => {
  // dist/postgis.test.js -> the repo's packages/ directory
  const packages = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const sources = ['db', 'api'].flatMap((pkg) => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push(p);
      }
    };
    walk(join(packages, pkg, 'src'));
    return out;
  });

  it('qualifies every ST_ function and every geometry/geography cast', () => {
    const bad: string[] = [];
    for (const file of sources) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        const code = line.trim();
        if (code.startsWith('//') || code.startsWith('*')) return;
        if (/(^|[^\w.}])ST_[A-Za-z]+\(/.test(line) || /::(geometry|geography)\b/.test(line)) {
          bad.push(`${file}:${i + 1}`);
        }
      });
    }
    assert.ok(sources.length > 5, 'found the sources');
    assert.deepEqual(bad, []);
  });
});
