import type postgres from "postgres";

export type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * One column of a bulk write: its Postgres type in the JSON record set, and
 * whether it is a GeoJSON geometry (sent as JSON, stored as a 2D 4326
 * geometry). The geometry columns are 2D; a source giving its positions a
 * height (a WFS serving `[lon, lat, z]`) has it dropped, not its poll failed.
 */
export interface ColumnSpec {
  name: string;
  type: string;
  geometry?: true;
}

/**
 * The rows one {@link writeBatches} statement sends at most, unless an operator sets a smaller
 * size. Also the ceiling: a larger statement only brings back the memory peak
 * the batches are there to avoid.
 */
export const DEFAULT_WRITE_BATCH_SIZE = 1000;

const WRITE_BATCH_SIZE = "OPENCONDITIONS_DB_WRITE_BATCH_SIZE";

/**
 * The rows one {@link writeBatches} statement sends at most,
 * `OPENCONDITIONS_DB_WRITE_BATCH_SIZE` (default {@link DEFAULT_WRITE_BATCH_SIZE}).
 * Statements that send only ids and small values, such as the binding queue's,
 * may still send all their rows at once. PostgreSQL holds a statement's
 * whole record set in memory, so a smaller batch lowers what one statement
 * needs at the cost of more round trips. The batches of one write share its
 * transaction whatever their size. A malformed value, or one above the
 * default, throws: the services read it at boot.
 */
export function writeBatchSizeFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[WRITE_BATCH_SIZE]?.trim() ?? "";
  if (raw === "") return DEFAULT_WRITE_BATCH_SIZE;
  const size = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(size >= 1 && size <= DEFAULT_WRITE_BATCH_SIZE)) {
    throw new Error(
      `${WRITE_BATCH_SIZE}: "${raw}" is not a whole number of rows from 1 to ${DEFAULT_WRITE_BATCH_SIZE}`,
    );
  }
  return size;
}

/** The rows in slices of one bulk statement each (see {@link writeBatchSizeFromEnv}). */
export function* writeBatches<T>(rows: readonly T[]): Generator<T[]> {
  const size = writeBatchSizeFromEnv();
  for (let i = 0; i < rows.length; i += size) yield rows.slice(i, i + size);
}

function selectExpr(c: ColumnSpec): string {
  return c.geometry
    ? `CASE WHEN jsonb_typeof(r.${c.name}) = 'object'
         THEN ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(r.${c.name}::text)), 4326) END`
    : `r.${c.name}`;
}

/**
 * Inserts rows in batches through `jsonb_to_recordset`, one statement per
 * batch, so thousands of rows cost a handful of round trips. `conflict` is
 * the `ON CONFLICT` clause, if any; `returning` a `RETURNING` list, whose
 * rows come back from every batch.
 */
export async function insertRows<R extends Record<string, unknown> = Record<string, unknown>>(
  sql: Sql,
  table: string,
  columns: readonly ColumnSpec[],
  rows: readonly Record<string, unknown>[],
  conflict = "",
  returning = "",
): Promise<R[]> {
  const names = columns.map((c) => c.name).join(", ");
  const exprs = columns.map(selectExpr).join(", ");
  const defs = columns.map((c) => `${c.name} ${c.geometry ? "jsonb" : c.type}`).join(", ");
  const out: R[] = [];
  for (const batch of writeBatches(rows)) {
    const result = await sql.unsafe<R[]>(
      `INSERT INTO conditions.${table} (${names})
       SELECT ${exprs} FROM jsonb_to_recordset($1::text::jsonb) AS r(${defs}) ${conflict}
       ${returning ? `RETURNING ${returning}` : ""}`,
      [JSON.stringify(batch)],
    );
    out.push(...result);
  }
  return out;
}

/**
 * Updates rows found by `key` in batches through `jsonb_to_recordset`,
 * setting every other given column from the new row.
 */
export async function updateRows<R extends Record<string, unknown> = Record<string, unknown>>(
  sql: Sql,
  table: string,
  key: ColumnSpec,
  columns: readonly ColumnSpec[],
  rows: readonly Record<string, unknown>[],
  returning = "",
): Promise<R[]> {
  const all = [key, ...columns];
  const set = columns.map((c) => `${c.name} = ${selectExpr(c)}`).join(", ");
  // The record set has the key column too: what comes back is the table's.
  const back = returning
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
    .map((c) => `t.${c}`)
    .join(", ");
  const defs = all.map((c) => `${c.name} ${c.geometry ? "jsonb" : c.type}`).join(", ");
  const out: R[] = [];
  for (const batch of writeBatches(rows)) {
    const result = await sql.unsafe<R[]>(
      `UPDATE conditions.${table} t SET ${set}
         FROM jsonb_to_recordset($1::text::jsonb) AS r(${defs})
        WHERE t.${key.name} = r.${key.name}
       ${back ? `RETURNING ${back}` : ""}`,
      [JSON.stringify(batch)],
    );
    out.push(...result);
  }
  return out;
}

/** `ON CONFLICT (key) DO UPDATE` setting every given column from the new row. */
export function upsertClause(key: readonly string[], columns: readonly ColumnSpec[]): string {
  const set = columns
    .filter((c) => !key.includes(c.name))
    .map((c) => `${c.name} = excluded.${c.name}`)
    .join(", ");
  return `ON CONFLICT (${key.join(", ")}) DO UPDATE SET ${set}`;
}
