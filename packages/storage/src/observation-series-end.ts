import { coreLog, seriesKeyOf } from "@openconditions/core";
import { contentHash } from "@openconditions/model";
import { type Sql, updateRows } from "./bulk.js";
import { type EndedSeries, keyString, type Rec } from "./observation-rows.js";
import { pause, RECORDS_PER_TURN } from "./pause.js";
import { clearShrink, noteShrink } from "./shrink.js";
import type { WriteContext } from "./write-records.js";

/**
 * Ends the polled change-only series of `sourceId` that a poll stating every
 * such reading of its source (`drafts`) did not state: a charge point taken
 * away, a site withdrawn, a point whose state is no longer published. Their
 * reading in effect takes `validUntil` = now, so the read stops extending it
 * by the source's polling, and fusion leaves it out. A later poll that states
 * the series again writes its reading anew. Only this instance's own series
 * end (a peer's copy of the source ends when the peer's ended reading
 * arrives). None does when the poll states fewer than half of the series in
 * effect, until consecutive complete polls have kept stating that shrink
 * for long enough ({@link noteShrink}): those it withholds are counted.
 */
export async function endUnstatedSeries(
  tx: Sql,
  sourceId: string,
  drafts: readonly Rec[],
  ctx: Pick<WriteContext, "registry" | "now">,
): Promise<{ ended: EndedSeries[]; withheld: number }> {
  const stated = await statedSeries(drafts);
  const changeOnly = ctx.registry
    .properties()
    .filter((p) => p.retention?.changeOnly)
    .map((p) => p.code);
  type Key = { series_id: string } & Record<"subject_key" | "property" | "qualifier_key", string>;
  // This instance's own polled series: a peer's copy of the source ends with the peer.
  const held = await tx.unsafe<Key[]>(
    `SELECT l.series_id::text AS series_id, l.subject_key, l.property, l.qualifier_key
       FROM conditions.observation_latest l
      WHERE l.source_id = $1 AND l.access_mode = 'bulk' AND l.property = ANY($2::text[])
        AND l.template #>> '{provenance,origin}' = 'feed' AND NOT (l.reading ? 'validUntil')
        AND jsonb_array_length(COALESCE(l.template #> '{provenance,originChain}', '[]'::jsonb)) = 0`,
    [sourceId, changeOnly],
  );
  const ending = held
    .filter(
      (r) =>
        !stated.has(
          keyString({
            subjectKey: r.subject_key,
            property: r.property,
            qualifierKey: r.qualifier_key,
            sourceId,
          }),
        ),
    )
    .map((r) => r.series_id);
  // A poll stating fewer than half of the series it held is more likely an
  // empty or cut-off answer than half its points gone: it ends none of them
  // until consecutive complete polls have kept stating the smaller set.
  const stating = held.length - ending.length;
  if (ending.length === 0 || 2 * stating >= held.length) {
    await clearShrink(tx, sourceId, "series");
    if (ending.length === 0) return { ended: [], withheld: 0 };
  } else {
    const shrink = await noteShrink(tx, sourceId, "series", {
      stated: stating,
      held: held.length,
      now: ctx.now,
    });
    if (!shrink.confirmed) {
      coreLog.warn(
        `[ingest] ${sourceId}: the poll states ${stating} of ${held.length} readings in effect; ` +
          `none is ended (${shrink.polls} such poll(s) since ${shrink.since})`,
      );
      return { ended: [], withheld: ending.length };
    }
    coreLog.warn(
      `[ingest] ${sourceId}: ${shrink.polls} complete polls since ${shrink.since} state ` +
        `${stating} of ${held.length} readings in effect; the other ${ending.length} end`,
    );
  }
  const rows = await tx.unsafe<
    { series_id: string; feature_id: string | null; property: string; record: Rec; reading: Rec }[]
  >(
    `SELECT series_id::text AS series_id, feature_id, property, reading,
            conditions.observation_record(template, reading) AS record
       FROM conditions.observation_latest WHERE series_id = ANY($1::bigint[])`,
    [ending],
  );
  const ended = rows.map(({ series_id, record, reading }) => {
    const { contentHash: _hash, ...rest } = record;
    const next: Rec = { ...rest, validUntil: ctx.now, recordedAt: ctx.now };
    next["contentHash"] = contentHash(next);
    // Keep the stored representation: a legacy row still keeps metadata in
    // its reading that a compact row's template holds. Ending it updates no
    // template, so re-encoding here would discard that legacy metadata.
    return {
      series_id,
      reading: {
        ...reading,
        validUntil: ctx.now,
        recordedAt: ctx.now,
        contentHash: next["contentHash"],
      },
    };
  });
  await updateRows(
    tx,
    "observation_latest",
    { name: "series_id", type: "bigint" },
    [
      { name: "reading", type: "jsonb" },
      { name: "effective_until", type: "timestamptz" },
      { name: "updated_at", type: "timestamptz" },
    ],
    ended.map((e) => ({ ...e, effective_until: ctx.now, updated_at: ctx.now })),
  );
  return {
    ended: rows.map((r) => ({ featureId: r.feature_id, property: r.property })),
    withheld: 0,
  };
}

/**
 * Ends the transient series of `sourceId` that a poll restating every
 * transient reading of its source still in effect (`drafts`) did not
 * restate. An anonymous vehicle's position is a series keyed by where the
 * vehicle stood, so each move starts a new series; the one it left is over,
 * not a second vehicle until its reading expires. Its reading expires now,
 * so reads leave it out and the sweep deletes it. Only this instance's own
 * polled series end.
 */
export async function endUnrestatedTransient(
  tx: Sql,
  sourceId: string,
  drafts: readonly Rec[],
  ctx: Pick<WriteContext, "registry" | "now">,
): Promise<EndedSeries[]> {
  const stated = await statedSeries(drafts);
  const transient = ctx.registry
    .properties()
    .filter((p) => p.transient)
    .map((p) => p.code);
  type Key = { series_id: string; feature_id: string | null } & Record<
    "subject_key" | "property" | "qualifier_key",
    string
  >;
  const held = await tx.unsafe<Key[]>(
    `SELECT l.series_id::text AS series_id, l.feature_id, l.subject_key, l.property, l.qualifier_key
       FROM conditions.observation_latest l
      WHERE l.source_id = $1 AND l.access_mode = 'bulk' AND l.property = ANY($2::text[])
        AND (l.expires_at IS NULL OR l.expires_at > $3::timestamptz)
        AND l.template #>> '{provenance,origin}' = 'feed'
        AND jsonb_array_length(COALESCE(l.template #> '{provenance,originChain}', '[]'::jsonb)) = 0`,
    [sourceId, transient, ctx.now],
  );
  const ending = held.filter(
    (r) =>
      !stated.has(
        keyString({
          subjectKey: r.subject_key,
          property: r.property,
          qualifierKey: r.qualifier_key,
          sourceId,
        }),
      ),
  );
  if (ending.length === 0) return [];
  await updateRows(
    tx,
    "observation_latest",
    { name: "series_id", type: "bigint" },
    [
      { name: "expires_at", type: "timestamptz" },
      { name: "updated_at", type: "timestamptz" },
    ],
    ending.map((r) => ({ series_id: r.series_id, expires_at: ctx.now, updated_at: ctx.now })),
  );
  return ending.map((r) => ({ featureId: r.feature_id, property: r.property }));
}

/** The series a poll's drafts state, keyed as `keyString` keys them. */
async function statedSeries(drafts: readonly Rec[]): Promise<Set<string>> {
  const stated = new Set<string>();
  let handled = 0;
  for (const draft of drafts) {
    if (++handled % RECORDS_PER_TURN === 0) await pause();
    // A draft the writer rejected as malformed states no series.
    let key: string;
    try {
      key = keyString(seriesKeyOf(draft));
    } catch {
      continue;
    }
    stated.add(key);
  }
  return stated;
}
