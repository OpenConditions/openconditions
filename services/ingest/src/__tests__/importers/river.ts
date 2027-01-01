import { defineImporter, emptyParseOutput } from "@openconditions/ingest-framework/importer";
import { closure } from "./planned-format.js";

/** A bridge closure bulletin: bridge number, road, longitude, latitude. */
export default defineImporter({
  family: "roads/river",
  slots: {
    "roads/river": {
      full(feed, payloads, { fetchedAt }) {
        const body = payloads["main"]?.[0]?.toString("utf8") ?? "";
        const [id, road, lon, lat] = body.split("|");
        if (!id || !road || !lon || !lat) throw new Error("malformed river bulletin");
        return {
          ...emptyParseOutput(),
          situations: [closure(feed, id, { road, at: [Number(lon), Number(lat)] }, fetchedAt)],
        };
      },
    },
  },
});
