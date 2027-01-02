import {
  accountFor,
  defineImporter,
  emptyParseOutput,
} from "@openconditions/ingest-framework/importer";
import { closure } from "./planned-format.js";

/** A bridge closure bulletin: bridge number, road, longitude, latitude. */
export default defineImporter({
  family: "roads/river",
  slots: {
    "roads/river": {
      full(feed, payloads, { fetchedAt }) {
        const [body = Buffer.alloc(0)] = payloads["main"] ?? [];
        const [id, road, lon, lat] = body.toString("utf8").split("|");
        if (!id || !road || !lon || !lat) throw new Error("malformed river bulletin");
        accountFor(body);
        return {
          ...emptyParseOutput(),
          situations: [closure(feed, id, { road, at: [Number(lon), Number(lat)] }, fetchedAt)],
        };
      },
    },
  },
});
