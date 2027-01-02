import { liveClauses, noneWithheld } from "@openconditions/core";
import type { AgreeingSituation, Validity } from "@openconditions/model";
import {
  CROWD_SOURCE_ID,
  openSourcePublication,
  type SourcePublication,
} from "@openconditions/storage";
import type postgres from "postgres";

type Db = postgres.Sql | postgres.TransactionSql;

/**
 * Opens the crowd's publication in `tx`: every crowd landing, vote, merge and
 * resolution holds its lock from the start, so none of them interleave.
 */
export function publishCrowd(tx: postgres.TransactionSql): Promise<SourcePublication> {
  return openSourcePublication(tx, [CROWD_SOURCE_ID]);
}

/** Who stands behind a stored situation, as agreement and reputation read it. */
export interface Actor {
  origin: string;
  sourceId: string;
  /** The reporter's key, on a crowd report until its reporter is deleted. */
  keyId?: string;
}

/** A stored situation as the crowd paths read it. */
export interface StoredSituation {
  id: string;
  kind: string;
  type: string;
  record: Record<string, unknown>;
  flaggedAt: Date | null;
  tombstoneReason: string | null;
}

const COLUMNS = ["id", "kind", "type", "record", "flagged_at", "tombstone_reason"];
const columns = (alias: string) => COLUMNS.map((c) => `${alias}.${c}`).join(", ");

interface Row {
  id: string;
  kind: string;
  type: string;
  record: Record<string, unknown>;
  flagged_at: Date | null;
  tombstone_reason: string | null;
}

function toSituation(row: Row): StoredSituation {
  return {
    id: row.id,
    kind: row.kind,
    type: row.type,
    record: row.record,
    flaggedAt: row.flagged_at,
    tombstoneReason: row.tombstone_reason,
  };
}

/** One stored situation, locked for the caller's transaction when asked. */
export async function loadSituation(
  db: Db,
  id: string,
  opts: { forUpdate?: boolean } = {},
): Promise<StoredSituation | undefined> {
  const rows = await db.unsafe<Row[]>(
    `SELECT ${columns("s")} FROM conditions.situation s
      WHERE s.id = $1${opts.forUpdate ? " FOR UPDATE" : ""}`,
    [id],
  );
  return rows[0] === undefined ? undefined : toSituation(rows[0]);
}

/** Stored situations by id. */
export async function loadSituations(db: Db, ids: readonly string[]): Promise<StoredSituation[]> {
  if (ids.length === 0) return [];
  const rows = await db.unsafe<Row[]>(
    `SELECT ${columns("s")} FROM conditions.situation s WHERE s.id = ANY($1::text[])`,
    [ids as string[]],
  );
  return rows.map(toSituation);
}

/**
 * The WHERE clauses of an official situation, aliased `t`, by which a crowd
 * report may be confirmed at `at`: one the lists give, which has begun, of a
 * source whose products may be passed on. A report it confirmed would publish
 * what it holds.
 */
export const confirmingClauses = (t: string, at: string): string[] => [
  ...liveClauses("situation", t, at),
  `(${t}.valid_from IS NULL OR ${t}.valid_from <= ${at}::timestamptz)`,
  noneWithheld(`${t}.source_id`, "share_derived"),
];

/**
 * The live situations of a kind and type within `metres` of a geometry, the
 * candidates agreement then decides on (`situationsAgree`). Superseded
 * reports (merged into a survivor) are included when asked, so a new report
 * near one finds its survivor. Of a feed there are only those that may confirm
 * a report at `now` ({@link confirmingClauses}).
 */
export async function nearbySituations(
  db: Db,
  target: StoredSituation,
  metres: number,
  opts: { origins: readonly string[]; now: string; includeSuperseded?: boolean },
): Promise<StoredSituation[]> {
  const geometry = (target.record["location"] as { geometry: unknown } | undefined)?.geometry;
  if (geometry === null || geometry === undefined) return [];
  const live = opts.includeSuperseded
    ? "(s.tombstoned_at IS NULL OR s.tombstone_reason = 'superseded')"
    : "s.tombstoned_at IS NULL";
  const rows = await db.unsafe<Row[]>(
    `SELECT ${columns("s")}
       FROM conditions.situation s
      WHERE s.kind = $1 AND s.type = $2 AND s.id <> $3
        AND s.origin = ANY($4::text[])
        AND ${noneWithheld("s.source_id", "share_derived")}
        AND ${live}
        AND (s.origin <> 'feed' OR (${confirmingClauses("s", "$7").join(" AND ")}))
        AND ST_DWithin(s.geom::geography, ST_SetSRID(ST_GeomFromGeoJSON($5), 4326)::geography, $6)`,
    [
      target.kind,
      target.type,
      target.id,
      opts.origins as string[],
      JSON.stringify(geometry),
      metres,
      opts.now,
    ],
  );
  return rows.map(toSituation);
}

/** Who stands behind a stored situation. */
export function actorOf(record: Record<string, unknown>): Actor {
  const provenance = (record["provenance"] ?? {}) as {
    origin?: string;
    sourceId?: string;
    reporter?: { keyId?: string };
  };
  return {
    origin: provenance.origin ?? "feed",
    sourceId: provenance.sourceId ?? "",
    ...(provenance.reporter?.keyId === undefined ? {} : { keyId: provenance.reporter.keyId }),
  };
}

/** The parts of a stored situation agreement reads. */
export function agreeing(situation: StoredSituation): AgreeingSituation {
  const record = situation.record as {
    location: { geometry: unknown };
    validity: Validity;
  };
  return {
    kind: situation.kind,
    type: situation.type,
    location: record.location,
    validity: record.validity,
  };
}
