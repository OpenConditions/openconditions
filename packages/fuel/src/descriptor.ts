import {
  type DomainDescriptor,
  defineDomain,
  feedBaseShape,
  OSM_SITE_REACH_KM,
  type SlotDescriptor,
} from "@openconditions/ingest-framework/importer";

/** What a fuel feed publishes: filling stations with their products, prices and stock. */
export const FUEL_PRODUCTS = ["fuel"] as const;

/**
 * A format of stations: a bulk poll's complete set, or an on-demand answer
 * for one cell.
 */
function stations(
  id: string,
  family: string,
  mode: "full" | "cell",
  properties: readonly string[],
  cellReach?: SlotDescriptor["cellReach"],
): SlotDescriptor {
  return {
    id,
    family,
    kind: "features",
    products: FUEL_PRODUCTS,
    produces: { kinds: ["fuel_station"], properties },
    modes: [mode],
    roles: { main: { required: true } },
    ...(cellReach === undefined ? {} : { cellReach }),
  };
}

/**
 * The fuel domain: filling stations and what their products cost, from
 * national price feeds and, read on demand, price services and OpenStreetMap.
 */
export const fuelDomain: DomainDescriptor = defineDomain({
  id: "fuel",
  products: FUEL_PRODUCTS,
  feedShape: feedBaseShape,
  slots: [
    stations("minetur", "registers", "full", ["fuel.price"]),
    stations("prix-carburants", "registers", "full", ["fuel.price", "fuel.product_available"]),
    stations(
      "tankerkoenig",
      "cells",
      "cell",
      ["fuel.price", "fuel.product_available", "facility.open_status"],
      "circle",
    ),
    // The cheapest stations around the cell's centre, however far off they are.
    stations("econtrol", "cells", "cell", ["fuel.price", "facility.open_status"], 25),
    stations("overpass", "cells", "cell", ["fuel.product_available"], OSM_SITE_REACH_KM),
  ],
});
