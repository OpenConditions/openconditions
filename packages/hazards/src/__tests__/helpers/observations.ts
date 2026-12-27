import type { ParseOutput, RecordDraft } from "@openconditions/ingest-framework";

export const byLocation = (out: ParseOutput, lat: number, lon: number) =>
  out.observations.find((o) => {
    const [x, y] = (o["location"] as { geometry: { coordinates: [number, number] } }).geometry
      .coordinates;
    return x === lon && y === lat;
  }) as RecordDraft;
