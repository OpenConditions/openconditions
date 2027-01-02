import { sourceFormatsOf } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { slotOf } from "./domains.js";

/**
 * Throws when a draft of `feed` carries a source format its own slot does not
 * declare. The model accepts any well-formed label, since a peer's readers
 * are not this instance's, so this is what catches a reader of ours naming a
 * format that is another's, or none's.
 */
export function assertSlotFormat(
  feed: Pick<CatalogFeed, "id" | "domain" | "format">,
  sourceFormat: unknown,
): void {
  const allowed = allowedFormats(feed);
  if (typeof sourceFormat === "string" && allowed.has(sourceFormat)) return;
  throw new Error(`${feed.id}: its reader wrote the undeclared source format ${sourceFormat}`);
}

const byDescriptor = new WeakMap<object, ReadonlySet<string>>();

/** The source formats a feed's slot declares, worked out once per descriptor. */
function allowedFormats(feed: Pick<CatalogFeed, "id" | "domain" | "format">): ReadonlySet<string> {
  const slot = slotOf(feed);
  const known = byDescriptor.get(slot);
  if (known !== undefined) return known;
  const allowed = sourceFormatsOf(slot);
  byDescriptor.set(slot, allowed);
  return allowed;
}
