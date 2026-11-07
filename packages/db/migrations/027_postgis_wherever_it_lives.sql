-- PostGIS, wherever it lives.
--
-- xhost is moving PostGIS out of the schema it was installed in and into a
-- schema of its own, `postgis`. The application code now reads that schema from
-- pg_extension and qualifies every PostGIS name with it (packages/db/src/
-- postgis.ts). A trigger body cannot do that: plpgsql resolves the names in it
-- through the search_path of whichever session fires it, so locations_derive()
-- would stop finding ST_MakePoint the moment the extension moves.
--
-- So the function carries its own search_path. It names every layout: `public`
-- (where an unqualified CREATE EXTENSION puts it), `extensions` (where it was
-- before the move) and `postgis` (after it). Postgres skips a schema that does
-- not exist, so this works before, during and after the move.
--
-- This changes a setting on one function. It does not create, drop or move the
-- extension, and it touches no rows.

ALTER FUNCTION locations_derive() SET search_path = public, extensions, postgis;
