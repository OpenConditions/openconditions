import { bearingDeg, bearingDelta, type LngLat, projectOntoPolyline } from "./geo.js";
import { refScore } from "./refs.js";
import type { BindInput, Candidate } from "./types.js";

// Approximate centres for city pairs named by motorway bulletins. Wikidata P625
// (CC0), rounded to 0.01°. These identify the axis only, never a road location.
const cities = new Map<string, LngLat>([
  ["Frankfurt", [8.68, 50.11]], // Q1794, Frankfurt am Main
  ["Kassel", [9.5, 51.32]], // Q2865
  ["München", [11.58, 48.14]], // Q1726
  ["Stuttgart", [9.18, 48.78]], // Q1022
  ["Pritzwalk", [12.18, 53.15]], // Q509952
  ["Schwerin", [11.42, 53.63]], // Q1709
]);

function corridorHeading(text: string, point: LngLat): number | undefined {
  const names = text.split(/->|→/, 3);
  if (names.length !== 2) return undefined;
  const [from, to] = names.map((name) => cities.get(name.trim()));
  if (!from || !to || from === to) return undefined;
  // Outside the corridor, or on a sharp detour, the two legs disagree.
  if (bearingDelta(bearingDeg(from, point), bearingDeg(point, to)) > 60) return undefined;
  return bearingDeg(from, to);
}

/** Break a close tie for display only. Keep both rivals and the original ambiguity. */
export function preferRival(
  point: LngLat,
  input: BindInput,
  nearest: Candidate,
  rival: Candidate,
): boolean {
  if (input.refs.length !== 1 || input.slipRoadOnly) return false;
  for (const { segment } of [nearest, rival]) {
    if (
      segment.highway !== "motorway" ||
      segment.coords.length < 2 ||
      refScore(input.refs, segment.ref) !== 1
    )
      return false;
  }
  if (input.travel && input.travel.kind !== "heading") return false;
  const heading = input.travel?.bearingDeg ?? corridorHeading(input.direction ?? "", point);
  if (heading === undefined) return false;
  const delta = ({ segment }: Candidate) =>
    bearingDelta(heading, projectOntoPolyline(point, segment.coords).bearing);
  return delta(nearest) >= 135 && delta(rival) <= 45;
}
