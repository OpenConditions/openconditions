type Rec = Record<string, unknown>;

export const effect = (id: string, kind: string, fields: Rec = {}): Rec => ({
  id,
  kind,
  v: 1,
  applicability: { kind: "all" },
  compliance: "mandatory",
  normalization: "complete",
  ...fields,
});

export function cifsFixtures(street: string, description: string) {
  const line = () => ({
    type: "LineString",
    coordinates: [
      [9.18, 48.78],
      [9.19, 48.79],
    ],
  });
  const road = () => ({ name: [{ lang: "de", text: street }] });

  function situation(id: string, over: Rec = {}): Rec {
    return {
      id: `oc:situation:test:${id}`,
      class: "situation",
      kind: "roadworks",
      type: "works",
      temporality: "live",
      certainty: "observed",
      severity: { label: "moderate", source: "derived" },
      description: [{ lang: "en", text: description }],
      validity: { status: "active", start: "2026-09-06T08:00:00Z", end: "2026-09-07T08:00:00Z" },
      effects: [],
      location: {
        geometry: line(),
        roads: [road()],
        direction: { value: "positive", basis: "geometry" },
      },
      provenance: { sourceUpdatedAt: "2026-09-06T09:00:00Z" },
      freshness: { fetchedAt: "2026-09-06T09:30:00Z" },
      ...over,
    };
  }

  return { situation, line, road };
}
