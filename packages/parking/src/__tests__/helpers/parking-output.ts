import type { ParseOutput, RecordDraft } from "@openconditions/ingest-framework";

export const areas = (feature: RecordDraft | undefined) =>
  ((feature?.["components"] ?? []) as { key: string; details: { capacity?: number } }[]).map(
    (c) => [c.key, c.details.capacity],
  );

type SiteSelector = (out: ParseOutput, stationId: string) => RecordDraft | undefined;

function observations(out: ParseOutput, feature: RecordDraft | undefined) {
  return out.observations.filter(
    (o) => (o["subject"] as { featureId: string }).featureId === feature?.["id"],
  );
}

/** One value per property, for suites that do not distinguish areas. */
export const readingsByProperty =
  (site: SiteSelector) =>
  (out: ParseOutput, stationId: string): Record<string, unknown> =>
    Object.fromEntries(
      observations(out, site(out, stationId)).map((o) => [
        o["property"],
        (o["result"] as { value: unknown }).value,
      ]),
    );

/** Keep duplicate properties, their component keys and publication order. */
export const orderedReadings = (site: SiteSelector) => (out: ParseOutput, stationId: string) =>
  observations(out, site(out, stationId)).map((o) => [
    o["property"],
    (o["subject"] as { componentKey?: string }).componentKey ?? "site",
    (o["result"] as { value: unknown }).value,
  ]);
