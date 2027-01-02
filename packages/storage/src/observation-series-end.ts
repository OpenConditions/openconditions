import { coreLog, seriesKeyOf } from "@openconditions/core";
import { contentHash } from "@openconditions/model";
import {
  type EndedSeries,
  keyString,
  type Rec,
  seriesRowKey,
  type WithheldSeries,
} from "./observation-rows.js";
import { pause, RECORDS_PER_TURN } from "./pause.js";
import type { SourcePublication } from "./publication.js";
import { moveDeadlines, updateSeries } from "./published-rows.js";
import { clearShrink, entriesBetween, noteShrink } from "./shrink.js";
import type { WriteContext } from "./write-records.js";

/** The properties whose reading holds until another is stated. */
const changeOnlyOf = (registry: WriteContext["registry"]) =>
  registry
    .properties()
    .filter((p) => p.retention?.changeOnly)
    .map((p) => p.code);

/** Ends the series `ending`: the reading in effect of each holds until `now`. */
async function endSeries(
  publication: SourcePublication,
  sourceId: string,
  ending: readonly string[],
  now: string,
): Promise<EndedSeries[]> {
  if (ending.length === 0) return [];
  const rows = await publication.tx.unsafe<
    { series_id: string; feature_id: string | null; property: string; record: Rec; reading: Rec }[]
  >(
    `SELECT series_id::text AS series_id, feature_id, property, reading,
            conditions.observation_record(template, reading) AS record
       FROM conditions.observation_latest WHERE series_id = ANY($1::bigint[])`,
    [ending as string[]],
  );
  const ended = rows.map(({ series_id, record, reading }) => {
    const { contentHash: _hash, ...rest } = record;
    const next: Rec = { ...rest, validUntil: now, recordedAt: now };
    next["contentHash"] = contentHash(next);
    // Keep the stored representation: a legacy row still keeps metadata in
    // its reading that a compact row's template holds. Ending it updates no
    // template, so re-encoding here would discard that legacy metadata.
    return {
      series_id,
      reading: {
        ...reading,
        validUntil: now,
        recordedAt: now,
        contentHash: next["contentHash"],
      },
    };
  });
  await updateSeries(
    publication,
    sourceId,
    [
      { name: "reading", type: "jsonb" },
      { name: "effective_until", type: "timestamptz" },
      { name: "updated_at", type: "timestamptz" },
    ],
    ended.map((e) => ({ ...e, effective_until: now, updated_at: now })),
  );
  return rows.map((r) => ({ featureId: r.feature_id, property: r.property }));
}

/**
 * Ends the polled change-only series of features their source answered for and
 * the decode left out. Ended before the series a poll does not state, they are
 * none of those that answer seems to lack.
 */
export async function endLeftOutSeries(
  publication: SourcePublication,
  sourceId: string,
  featureIds: readonly string[],
  ctx: Pick<WriteContext, "registry" | "now">,
): Promise<EndedSeries[]> {
  const held = await publication.tx.unsafe<{ series_id: string }[]>(
    `SELECT l.series_id::text AS series_id
       FROM conditions.observation_latest l
      WHERE l.source_id = $1 AND l.access_mode = 'bulk' AND l.property = ANY($2::text[])
        AND l.feature_id = ANY($3::text[])
        AND l.template #>> '{provenance,origin}' = 'feed' AND NOT (l.reading ? 'validUntil')`,
    [sourceId, changeOnlyOf(ctx.registry), featureIds as string[]],
  );
  const ending = held.map((r) => r.series_id);
  return endSeries(publication, sourceId, ending, ctx.now);
}

/**
 * Ends the polled change-only series of `sourceId` that a poll stating every
 * such reading of its source (`drafts`) did not state: a charge point taken
 * away, a site withdrawn, a point whose state is no longer published. Their
 * reading in effect takes `validUntil` = now, so the read stops extending it
 * by the source's polling, and fusion leaves it out. A later poll that states
 * the series again writes its reading anew. None ends where the poll states fewer than
 * half of the series in effect, which is more likely an empty or cut-off answer than half
 * its points gone. They end once the publisher has gone on with the same smaller set for
 * long enough ({@link noteShrink}): each answer states at least half of what the one
 * before it did, and the other way round. A point that comes or goes in between changes
 * nothing about that.
 */
export async function endUnstatedSeries(
  publication: SourcePublication,
  sourceId: string,
  drafts: readonly Rec[],
  ctx: Pick<WriteContext, "registry" | "now" | "polledAt">,
): Promise<{ ended: EndedSeries[]; withheld?: WithheldSeries }> {
  const { tx } = publication;
  const stated = await statedSeries(drafts);
  type Key = { series_id: string } & Record<"subject_key" | "property" | "qualifier_key", string>;
  const held = await tx.unsafe<Key[]>(
    `SELECT l.series_id::text AS series_id, l.subject_key, l.property, l.qualifier_key
       FROM conditions.observation_latest l
      WHERE l.source_id = $1 AND l.access_mode = 'bulk' AND l.property = ANY($2::text[])
        AND l.template #>> '{provenance,origin}' = 'feed' AND NOT (l.reading ? 'validUntil')`,
    [sourceId, changeOnlyOf(ctx.registry)],
  );
  const ending: string[] = [];
  const entries: string[] = [];
  for (const row of held) {
    (stated.has(seriesRowKey(row, sourceId)) ? entries : ending).push(row.series_id);
  }
  if (2 * entries.length >= held.length) {
    await clearShrink(tx, sourceId, "series");
    return { ended: await endSeries(publication, sourceId, ending, ctx.now) };
  }
  const mostOf = (before: readonly string[], now: readonly string[]) =>
    2 * entriesBetween(before, now).stated >= before.length;
  const shrink = await noteShrink(tx, sourceId, "series", {
    // A series is the same whoever asks for it, so the answers alone decide.
    baseline: "series",
    answer: { entries, listed: entries.length, unread: 0 },
    answeredAt: ctx.polledAt ?? ctx.now,
    agrees: (before) => mostOf(before.entries, entries) && mostOf(entries, before.entries),
  });
  const which = `${entries.length} of ${held.length} readings in effect`;
  if (!shrink.confirmed) {
    coreLog.warn(
      `[ingest] ${sourceId}: the poll states ${which}; ` +
        `none is ended (${shrink.answers} such answer(s) agree since ${shrink.agreedSince})`,
    );
    return { ended: [], withheld: { series: ending.length, held: held.length, shrink } };
  }
  coreLog.warn(
    `[ingest] ${sourceId}: ${shrink.answers} complete answers since ${shrink.agreedSince} ` +
      `agree and state ${which}; the other ${ending.length} end`,
  );
  await clearShrink(tx, sourceId, "series");
  return { ended: await endSeries(publication, sourceId, ending, ctx.now) };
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
  publication: SourcePublication,
  sourceId: string,
  drafts: readonly Rec[],
  ctx: Pick<WriteContext, "registry" | "now">,
): Promise<EndedSeries[]> {
  const { tx } = publication;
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
        AND l.template #>> '{provenance,origin}' = 'feed'`,
    [sourceId, transient, ctx.now],
  );
  const ending = held.filter((r) => !stated.has(seriesRowKey(r, sourceId)));
  if (ending.length === 0) return [];
  await moveDeadlines(
    publication,
    sourceId,
    "observation_latest",
    ending.map((r) => ({ key: r.series_id, expiresAt: ctx.now })),
  );
  return ending.map((r) => ({ featureId: r.feature_id, property: r.property }));
}

/**
 * A complete site revision replaces its inventory, including declared channels
 * that reported no value. A silent site or a missing measurement says nothing.
 * Recheck unchanged sites too: a partial poll may have changed the feature
 * without authority to end anything. Leave explicit deadlines to their owner.
 */
export async function endRetiredChannels(
  publication: SourcePublication,
  sourceId: string,
  sites: readonly Rec[],
  drafts: readonly Rec[],
  now: string,
): Promise<EndedSeries[]> {
  const { tx } = publication;
  const ids = sites
    .filter((s) => s["kind"] === "measurement_site" && s["tombstone"] === undefined)
    .map((s) => s["id"] as string);
  if (!ids.length) return [];
  const candidates = await tx<
    {
      series_id: string;
      feature_id: string;
      property: string;
      subject_key: string;
      qualifier_key: string;
    }[]
  >`
    SELECT l.series_id::text AS series_id,l.feature_id,l.property,l.subject_key,l.qualifier_key
      FROM conditions.observation_latest l
     WHERE l.source_id=${sourceId} AND l.feature_id=ANY(${ids}::text[]) AND l.component_key IS NOT NULL
       AND l.access_mode='bulk' AND l.template #>> '{provenance,origin}'='feed'
       AND l.expires_at IS NULL AND l.effective_from <= ${now}::timestamptz
       AND NOT (l.reading ? 'validUntil' OR l.reading ? 'forecast')
       AND NOT EXISTS (SELECT FROM conditions.feature_component c
        WHERE c.feature_id=l.feature_id AND c.key=l.component_key
          AND c.kind='sensor_channel' AND c.details->>'property'=l.property)`;
  if (!candidates.length) return [];
  const stated = await statedSeries(drafts);
  const retired = candidates.filter((r) => !stated.has(seriesRowKey(r, sourceId)));
  await moveDeadlines(
    publication,
    sourceId,
    "observation_latest",
    retired.map((row) => ({ key: row.series_id, expiresAt: now })),
  );
  return retired.map((r) => ({ featureId: r.feature_id, property: r.property }));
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
