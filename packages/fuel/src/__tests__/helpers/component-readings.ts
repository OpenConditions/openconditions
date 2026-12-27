import type { RecordDraft } from "@openconditions/ingest-framework";

/** One station's readings of a property, keyed by fuel product in response order. */
export function readingsFor<Id, T = RecordDraft>(
  featureId: (id: Id) => string,
  project?: (reading: RecordDraft) => T,
) {
  return (observations: readonly RecordDraft[], id: Id, property: string) => {
    const target = featureId(id);
    const readings = new Map<string, RecordDraft | T>();
    for (const o of observations) {
      if (o["property"] !== property) continue;
      const subject = o["subject"] as { featureId: string; componentKey: string };
      if (subject.featureId === target)
        readings.set(subject.componentKey, project ? project(o) : o);
    }
    return readings;
  };
}
