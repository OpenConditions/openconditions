import { assertRegistryCovers, type HeldCodes, type Registry } from "@openconditions/model";
import type postgres from "postgres";

/**
 * Each non-null code column leads a B-tree index. Seek past all copies of
 * the previous code in one step. The lateral query returns no row at the
 * end, so the walk stops even for an empty table or an unknown last code.
 */
function distinctCodes(
  sql: postgres.Sql,
  table: "situation" | "feature" | "feature_component" | "offer" | "observation_latest",
) {
  const column = sql(table === "observation_latest" ? "property" : "kind");
  return sql`(
    WITH RECURSIVE codes(code) AS (
      (SELECT ${column} FROM conditions.${sql(table)} ORDER BY ${column} LIMIT 1)
      UNION ALL
      SELECT successor.code FROM codes
      CROSS JOIN LATERAL (
        SELECT ${column} FROM conditions.${sql(table)}
        WHERE ${column} > codes.code ORDER BY ${column} LIMIT 1
      ) AS successor(code)
    )
    SELECT code FROM codes
  )`;
}

/**
 * The registry-governed codes stored rows hold: the wire formats of the
 * loaded sources (a source no longer loaded keeps its row, inactive, and
 * nothing reads its format), the kinds of every class table and component, and the
 * properties of every observation series.
 */
export async function storedRegistryCodes(sql: postgres.Sql): Promise<HeldCodes> {
  const formats = await sql<{ format: string }[]>`
    SELECT DISTINCT format FROM conditions.source WHERE active ORDER BY format`;
  const kinds = await sql<
    { class: "feature" | "component" | "situation" | "offer"; code: string }[]
  >`
    SELECT 'situation' AS class, code FROM ${distinctCodes(sql, "situation")} AS s
    UNION ALL SELECT 'feature', code FROM ${distinctCodes(sql, "feature")} AS f
    UNION ALL SELECT 'component', code FROM ${distinctCodes(sql, "feature_component")} AS c
    UNION ALL SELECT 'offer', code FROM ${distinctCodes(sql, "offer")} AS o
    ORDER BY class, code`;
  const properties = await sql<{ property: string }[]>`
    SELECT code AS property FROM ${distinctCodes(sql, "observation_latest")} AS p ORDER BY property`;
  return {
    sourceFormats: formats.map((r) => r.format),
    kinds: kinds.map((r) => ({ class: r.class, code: r.code })),
    properties: properties.map((r) => r.property),
  };
}

/**
 * The boot check every service runs once the schema is migrated: fail when the database
 * holds a code the running registry does not register, instead of serving or
 * federating rows no schema describes. The caller passes the assembled
 * production registry (core never imports it).
 *
 * A service that reads no feed passes `sourceFormats: false`: the loaded
 * sources are ingest's to sync, and a release that retires a format would
 * otherwise fail such a service's boot until ingest had marked the source
 * inactive, though it never reads that format.
 */
export async function assertStoredCodesRegistered(
  sql: postgres.Sql,
  registry: Registry,
  opts: { sourceFormats?: boolean } = {},
): Promise<void> {
  const held = await storedRegistryCodes(sql);
  assertRegistryCovers(
    registry,
    opts.sourceFormats === false ? { ...held, sourceFormats: [] } : held,
  );
}
