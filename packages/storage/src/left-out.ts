import type { Registry } from "@openconditions/model";
import type postgres from "postgres";
import { updateCanonicalView } from "./canonical-view.js";
import { deleteSeriesHistory } from "./observation-partitions.js";
import { openSourcePublication, type SourcePublication } from "./publication.js";
import { removeRows } from "./published-rows.js";
import { tombstoneRecords, writeSnapshotIn } from "./write-records.js";

type Rec = Record<string, unknown>;

/** What an operator keeps no more of a polled source. */
export interface LeftOutRecords {
  /** Readings of these properties. */
  properties: ReadonlySet<string>;
  /** Readings about a component of a feature. */
  components: boolean;
  /** Situations derived from its readings. */
  situations: boolean;
  /** Samples and summaries of the readings that stay. */
  history: boolean;
}

export interface RemoveLeftOutOptions {
  registry: Registry;
  instanceId: string;
  now: () => string;
  /** A feature without the components that are left out; the same object where it has none of them. */
  strip: (feature: Rec) => Rec;
  /** Whether the selection still stands: asked in every transaction, under the source's lock. */
  stands: (tx: postgres.TransactionSql) => Promise<boolean>;
}

export interface RemovedCounts {
  readings: number;
  situations: number;
  features: number;
  /** Series that lost their history and stay. */
  histories: number;
}

/** Rows one transaction takes: a poll of the source waits for no more than that. */
const BATCH = 1000;

/** What sealing added to a stored record, which a draft does not state. */
function draftOf(record: Rec): Rec {
  const {
    canonicalId: _canonical,
    domain: _domain,
    revision: _revision,
    recordedAt: _recorded,
    contentHash: _hash,
    provenance,
    ...draft
  } = record;
  const { instanceId: _instance, ...stated } = provenance as Rec;
  return { ...draft, provenance: stated };
}

/**
 * Takes what is left out of a source's selection from everything a reader sees:
 * its readings with their history, the situations derived from them, the
 * components of its sites, and the history of the readings that stay. What stays
 * keeps its identity, its clocks and its own history. In batches, each one
 * publication, so a peer learns of every one and a poll never waits for all of
 * it; begun again it finds what is left. It ends early, having said so by what it
 * counted, once the selection is another one.
 */
export async function removeLeftOut(
  sql: postgres.Sql,
  sourceId: string,
  left: LeftOutRecords,
  opts: RemoveLeftOutOptions,
): Promise<RemovedCounts> {
  const removed: RemovedCounts = { readings: 0, situations: 0, features: 0, histories: 0 };
  /** Runs `step` on batches until one comes back short. */
  const inBatches = async (
    step: (publication: SourcePublication, after: string) => Promise<readonly string[]>,
  ): Promise<number> => {
    let after = "";
    let total = 0;
    for (;;) {
      const keys = (await sql.begin(async (tx) => {
        const publication = await openSourcePublication(tx, [sourceId]);
        return (await opts.stands(tx)) ? step(publication, after) : [];
      })) as readonly string[];
      total += keys.length;
      if (keys.length < BATCH) return total;
      after = keys.at(-1) as string;
    }
  };

  if (left.properties.size > 0 || left.components) {
    removed.readings = await inBatches((publication) =>
      removeReadings(publication, sourceId, left, opts),
    );
  }
  if (left.situations) {
    removed.situations = await inBatches(async (publication) => {
      const rows = await publication.tx<{ id: string }[]>`
        SELECT id FROM conditions.situation
         WHERE source_id = ${sourceId} AND origin = 'derived' AND tombstoned_at IS NULL
         ORDER BY id LIMIT ${BATCH}`;
      const ids = rows.map(({ id }) => id);
      const ctx = { registry: opts.registry, now: opts.now() };
      await tombstoneRecords(publication, sourceId, "situation", ids, "withdrawn", ctx);
      return ids;
    });
  }
  if (left.properties.size > 0 || left.components) {
    await inBatches(async (publication, after) => {
      const rows = await publication.tx<{ id: string; record: Rec }[]>`
        SELECT id, record FROM conditions.feature
         WHERE source_id = ${sourceId} AND tombstoned_at IS NULL AND record ? 'components'
           AND id > ${after} ORDER BY id LIMIT ${BATCH}`;
      const features = rows.flatMap(({ record }) => {
        const kept = opts.strip(record);
        return kept === record ? [] : [draftOf(kept)];
      });
      if (features.length > 0) {
        const { rejected } = await writeSnapshotIn(
          publication,
          sourceId,
          { features },
          {
            registry: opts.registry,
            instanceId: opts.instanceId,
            now: opts.now(),
            complete: false,
            rebuilt: true,
          },
        );
        if (rejected.length > 0) {
          throw new Error(`${sourceId}: ${rejected.length} stored site(s) cannot be rewritten`);
        }
      }
      removed.features += features.length;
      return rows.map(({ id }) => id);
    });
  }
  if (left.history) {
    await inBatches(async ({ tx }, after) => {
      const rows = await tx<{ id: string }[]>`
        SELECT series_id::text AS id FROM conditions.observation_latest
         WHERE source_id = ${sourceId} AND series_id > ${after === "" ? "0" : after}::bigint
         ORDER BY series_id LIMIT ${BATCH}`;
      const ids = rows.map(({ id }) => id);
      const samples = await deleteSeriesHistory(tx, ids);
      const hourly = await tx`
        DELETE FROM conditions.observation_rollup_hourly WHERE series_id = ANY(${ids}::bigint[])`;
      const daily = await tx`
        DELETE FROM conditions.observation_rollup_daily WHERE series_id = ANY(${ids}::bigint[])`;
      if (samples + hourly.count + daily.count > 0) removed.histories += ids.length;
      return ids;
    });
  }
  return removed;
}

/** Deletes one batch of the readings left out, with their history, and has the fused rows follow. */
async function removeReadings(
  publication: SourcePublication,
  sourceId: string,
  left: LeftOutRecords,
  { registry, instanceId, now }: RemoveLeftOutOptions,
): Promise<readonly string[]> {
  const { tx } = publication;
  const rows = await tx<{ id: string }[]>`
    SELECT series_id::text AS id FROM conditions.observation_latest
     WHERE source_id = ${sourceId} AND access_mode = 'bulk'
       AND (property = ANY(${[...left.properties]}::text[])
         OR (${left.components} AND component_key IS NOT NULL))
     ORDER BY series_id LIMIT ${BATCH}`;
  const ids = rows.map(({ id }) => id);
  if (ids.length === 0) return ids;
  await deleteSeriesHistory(tx, ids);
  const gone = await removeRows<{ feature_id: string | null; property: string }>(
    publication,
    sourceId,
    "observation_latest",
    ids,
    { ended: false, returning: "feature_id, property" },
  );
  await updateCanonicalView(
    publication,
    registry,
    {
      sourceId,
      featureIds: [],
      observations: [],
      ended: gone.flatMap(({ feature_id, property }) =>
        feature_id === null ? [] : [{ featureId: feature_id, properties: [property] }],
      ),
    },
    { instanceId, now: now() },
  );
  return ids;
}
