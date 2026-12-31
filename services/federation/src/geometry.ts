import { checkGeometryPlausibility } from "@openconditions/contrib-core";

/** Why a received geometry cannot be right; empty when it can. */
export const implausibleGeometry = (geometry: unknown): string[] => [
  ...checkGeometryPlausibility(geometry as Parameters<typeof checkGeometryPlausibility>[0]),
];
