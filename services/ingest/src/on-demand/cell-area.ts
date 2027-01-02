import type { SlotDescriptor } from "@openconditions/importer-contract";
import { type Cell, liesAt, type RecordDraft } from "@openconditions/ingest-framework";

/** The records one cell was answered with. */
export interface CellRecords {
  features: RecordDraft[];
  observations: RecordDraft[];
  offers: RecordDraft[];
}

/**
 * What of a cell's answer lies where the cell was asked about, and how many of
 * its records do not: a feature placed elsewhere, or nowhere, with its readings
 * and offers. Throws where that is all there is, since such an answer is one to
 * another question and says nothing of the cell.
 */
export function placedRecords(
  records: CellRecords,
  cell: Cell,
  reach: SlotDescriptor["cellReach"],
): CellRecords & { strays: number } {
  const geometryOf = ({ location }: RecordDraft) =>
    (location as { geometry?: unknown } | undefined)?.geometry;
  const features = records.features.filter((draft) => liesAt(geometryOf(draft), cell, reach));
  const placed = new Set(features.map(({ id }) => id));
  const isOfPlaced = ({ subject }: RecordDraft) => {
    const { featureId, id } = (subject ?? {}) as { featureId?: unknown; id?: unknown };
    return placed.has(featureId ?? id);
  };
  const observations = records.observations.filter(isOfPlaced);
  const offers = records.offers.filter(isOfPlaced);
  const count = (of: CellRecords) => of.features.length + of.observations.length + of.offers.length;
  const strays = count(records) - count({ features, observations, offers });
  if (strays > 0 && features.length === 0) {
    throw new Error(`none of the ${strays} records of the answer lies where it was asked about`);
  }
  return { features, observations, offers, strays };
}
