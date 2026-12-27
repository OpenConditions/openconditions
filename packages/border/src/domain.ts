import {
  defineIngestDomain,
  type FeedFormat,
  type IngestDomain,
} from "@openconditions/ingest-framework";
import { type BorderCatalogFeed, borderFeedShape } from "./feed-schema.js";
import { parseCbp } from "./formats/cbp.js";
import { parseCbsa } from "./formats/cbsa.js";
import { parseGranica } from "./formats/granica.js";

/** What a border feed publishes: crossings and how long their queues are. */
export const BORDER_PRODUCTS = ["waits"] as const;

/** A format of one agency's wait times, read from one `main` payload. */
function waits(
  id: string,
  parse: FeedFormat<BorderCatalogFeed>["parse"],
  properties: readonly string[] = ["border.wait"],
): FeedFormat<BorderCatalogFeed> {
  return {
    id,
    kind: "features",
    products: BORDER_PRODUCTS,
    produces: { kinds: ["border_crossing", "lane_group"], properties },
    endpoints: { main: { required: true } },
    parse,
  };
}

const FORMATS: FeedFormat<BorderCatalogFeed>[] = [
  waits("cbp-bwt", parseCbp, ["border.wait", "facility.open_status"]),
  waits("cbsa-bwt", parseCbsa),
  waits("granica-html", parseGranica),
];

/**
 * The border domain: land border crossings and the waits their inspecting
 * agencies publish for each queue. The records are the border model's kinds;
 * the domain is where their feeds and formats live.
 */
export const borderDomain: IngestDomain<BorderCatalogFeed> = defineIngestDomain<BorderCatalogFeed>({
  id: "border",
  products: BORDER_PRODUCTS,
  feedShape: borderFeedShape,
  formats: Object.fromEntries(FORMATS.map((format) => [format.id, format])),
  resolvers: [],
});
