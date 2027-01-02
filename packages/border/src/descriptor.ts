import {
  type DomainDescriptor,
  defineDomain,
  type SlotDescriptor,
} from "@openconditions/ingest-framework/importer";
import { borderFeedShape } from "./feed-schema.js";

/** What a border feed publishes: crossings and how long their queues are. */
export const BORDER_PRODUCTS = ["waits"] as const;

/** A format of one agency's wait times, read from one `main` payload. */
function waits(id: string, properties: readonly string[] = ["border.wait"]): SlotDescriptor {
  return {
    id,
    family: "waits",
    kind: "features",
    products: BORDER_PRODUCTS,
    produces: { kinds: ["border_crossing", "lane_group"], properties },
    modes: ["full"],
    roles: { main: { required: true } },
  };
}

/**
 * The border domain: land border crossings and the waits their inspecting
 * agencies publish for each queue. The records are the border model's kinds;
 * the domain is where their feeds and formats live.
 */
export const borderDomain: DomainDescriptor = defineDomain({
  id: "border",
  products: BORDER_PRODUCTS,
  feedShape: borderFeedShape,
  slots: [
    waits("cbp-bwt", ["border.wait", "facility.open_status"]),
    // A table cut at the end of a row reads as a shorter one.
    { ...waits("cbsa-bwt"), completeness: { end: "unmarked" } },
    { ...waits("granica-html"), roles: { main: { required: true, html: true } } },
  ],
});
