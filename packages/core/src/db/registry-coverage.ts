import {
  assertRegistryCovers,
  type HeldCodes,
  type KindClass,
  type Registry,
} from "@openconditions/model";
import type postgres from "postgres";

/**
 * Seek past all copies of the last code using the leading B-tree column.
 * Short vocabularies need only one row per seek. After every 64 seeks,
 * try 16 adjacent rows and keep batching while the first and last codes
 * differ. This saves seeks on dense runs without walking long
 * stretches of duplicates. An empty batch ends the walk.
 *
 * A code cannot span two seeks. Group up to 64 consecutive seeks per
 * result row so PostgreSQL only needs to deduplicate and sort codes
 * within each page. Pages are already in code order by step.
 */
function distinctCodes(
  sql: postgres.Sql,
  table: "situation" | "feature" | "feature_component" | "offer" | "observation_latest",
) {
  const column = sql(table === "observation_latest" ? "property" : "kind");
  return sql`(
    WITH RECURSIVE batches(batch, step) AS (
      SELECT ARRAY(SELECT ${column} FROM conditions.${sql(table)} ORDER BY ${column} LIMIT 1),
             1::bigint
      UNION ALL
      SELECT ARRAY(
        -- The fixed inner limit keeps the planner from costing a variable
        -- limit as a fraction of the table and triggering JIT at boot.
        SELECT code FROM (
          SELECT ${column} AS code FROM conditions.${sql(table)}
          WHERE ${column} > batch[cardinality(batch)]
          ORDER BY ${column} LIMIT 16
        ) AS candidates
        ORDER BY code
        LIMIT CASE WHEN step % 64 = 0 OR batch[1] <> batch[cardinality(batch)] THEN NULL ELSE 1 END
      ), step + 1
      FROM batches WHERE cardinality(batch) > 0
    )
    SELECT page, json_agg(DISTINCT code ORDER BY code) AS codes
    FROM (SELECT step / 64 AS page, unnest(batch) AS code FROM batches) AS entries
    GROUP BY page
  )`;
}

/**
 * The registry-governed codes stored rows hold: the wire formats of the
 * loaded sources (a source no longer loaded keeps its row, inactive, and
 * nothing reads its format), the kinds of every class table and component, and the
 * properties of every observation series.
 */
export async function storedRegistryCodes(sql: postgres.Sql): Promise<HeldCodes> {
  const rows = await sql<{ class: KindClass | "source_format" | "property"; codes: string[] }[]>`
    SELECT 'source_format' AS class, row_number() OVER (ORDER BY format) AS page,
           json_build_array(format) AS codes
    FROM (SELECT DISTINCT format FROM conditions.source WHERE active) AS formats
    UNION ALL SELECT 'situation', page, codes FROM ${distinctCodes(sql, "situation")} AS s
    UNION ALL SELECT 'feature', page, codes FROM ${distinctCodes(sql, "feature")} AS f
    UNION ALL SELECT 'component', page, codes FROM ${distinctCodes(sql, "feature_component")} AS c
    UNION ALL SELECT 'offer', page, codes FROM ${distinctCodes(sql, "offer")} AS o
    UNION ALL SELECT 'property', page, codes FROM ${distinctCodes(sql, "observation_latest")} AS p
    ORDER BY class, page`;
  const sourceFormats: string[] = [];
  const kinds: { class: KindClass; code: string }[] = [];
  const properties: string[] = [];
  for (const { class: cls, codes } of rows) {
    if (cls === "source_format") sourceFormats.push(...codes);
    else if (cls === "property") properties.push(...codes);
    else for (const code of codes) kinds.push({ class: cls, code });
  }
  return { sourceFormats, kinds, properties };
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
