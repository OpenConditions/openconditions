import { type DomainDescriptor, defineDomain } from "@openconditions/ingest-framework/importer";
import { vehiclesFeedShape } from "./feed-schema.js";

/** What a vehicles feed publishes: where road maintenance fleets are and what they do. */
export const VEHICLES_PRODUCTS = ["maintenance"] as const;

/**
 * The vehicles domain: the positions and work of the service vehicles an
 * authority tracks, as `@openconditions/model-vehicles` models them.
 */
export const vehiclesDomain: DomainDescriptor = defineDomain({
  id: "vehicles",
  products: VEHICLES_PRODUCTS,
  feedShape: vehiclesFeedShape,
  slots: [
    {
      id: "iowa-avl",
      family: "fleets",
      atomicMeasurements: true,
      kind: "measurements",
      products: ["maintenance"],
      completeness: { empty: "answer" },
      modes: ["full"],
      roles: { main: { required: true } },
    },
    {
      id: "digitraffic",
      family: "fleets",
      kind: "measurements",
      products: ["maintenance"],
      // Off season and at night no vehicle may be out.
      completeness: { empty: "answer" },
      // Each poll states every vehicle's latest position, so the place a vehicle left is no longer one.
      transient: "restated",
      modes: ["full"],
      // The latest positions; the routes behind them, for trails, are optional.
      roles: { main: { required: true }, routes: { required: false, beside: true } },
    },
  ],
});
