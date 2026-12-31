import { defineImporter } from "@openconditions/ingest-framework/importer";
import { osmiumWays } from "../osm/osmium.js";
import { overpassMaxspeed, overpassWays } from "../osm/overpass.js";

/** OpenStreetMap's roads, which no feed carries. */
export default defineImporter({
  family: "roads/osm",
  auxiliary: {
    "roads/osm-extract-ways": osmiumWays,
    "roads/osm-overpass-maxspeed": overpassMaxspeed,
    "roads/osm-overpass-ways": overpassWays,
  },
});
