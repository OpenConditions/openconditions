import type { OutputFacts } from "@openconditions/importer-contract";
import type { RecordDraft } from "@openconditions/ingest-framework";
import type postgres from "postgres";

type Covered = NonNullable<OutputFacts["covered"]>;

/**
 * Refuses a publication over whose stored readings, still shown, the source's
 * metadata says nothing any more: their station has no place or terms then.
 * Which stations and channels are covered is what the decode states; that every
 * stored reading is among them is checked here, under the source's lock. A
 * reading of a station that needs a credit of its own stands only if this poll
 * restates it with one.
 */
export async function checkRetainedReadings(
  tx: postgres.TransactionSql,
  sourceId: string,
  covered: Covered | undefined,
  observations: readonly RecordDraft[],
  at: string,
): Promise<void> {
  if (covered === undefined) {
    throw new Error(`${sourceId}: the decode does not say which stored readings it covers`);
  }
  const spans = new Map<string, Covered[number]>();
  const credited = new Set<string>();
  for (const entry of covered) {
    if (entry.credited) credited.add(entry.recordId);
    for (const component of entry.components) {
      spans.set(JSON.stringify([entry.recordId, component]), entry);
    }
  }
  const restated = new Set(
    observations
      .filter((draft) => (draft["provenance"] as { upstream?: unknown[] }).upstream?.length)
      .map((draft) => draft["id"]),
  );
  const retained = await tx<{ id: string; station: string; component: string }[]>`
    SELECT record->>'id' AS id,
           record #>> '{provenance,recordId}' AS station,
           record #>> '{subject,componentKey}' AS component
      FROM (
        SELECT conditions.observation_record(l.template, l.reading) AS record
          FROM conditions.observation_latest l
         WHERE l.source_id = ${sourceId}
           AND (l.expires_at IS NULL OR l.expires_at > ${at}::timestamptz)
      ) live`;
  const day = at.slice(0, 10);
  for (const { id, station, component } of retained) {
    const span = spans.get(JSON.stringify([station, component]));
    if (
      span === undefined ||
      day < span.from ||
      day > span.until ||
      (credited.has(station) && !restated.has(id))
    ) {
      throw new Error(
        `${sourceId}: incoherent retained observation, its metadata covers it no more; ` +
          "keeping the last-good publication until it expires",
      );
    }
  }
}
