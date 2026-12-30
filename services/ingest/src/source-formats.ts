import type { CatalogFeed } from "@openconditions/ingest-framework";
import { INGEST_DOMAINS } from "./domains.js";

let declared: ReadonlySet<string> | undefined;

/**
 * The source formats a parser of this service may put on a record: the
 * formats its domains declare and the decoders of their reference data. The
 * model accepts any well-formed label, since a peer's parsers are not this
 * instance's, so this is what catches a parser of ours naming a format that
 * does not exist. `crowd` and `derived` are not here: no feed's parser writes
 * a report or a fusion.
 */
export function localSourceFormats(): ReadonlySet<string> {
  declared ??= new Set(
    INGEST_DOMAINS.flatMap((domain) =>
      Object.entries(domain.formats).flatMap(([id, format]) => [
        id,
        ...Object.values(format.endpoints).flatMap((role) => role.decoders ?? []),
      ]),
    ),
  );
  return declared;
}

/** Throws when a draft of `feed` carries a source format this service does not declare. */
export function assertLocalFormat(
  feed: Pick<CatalogFeed, "id" | "format">,
  sourceFormat: unknown,
): void {
  // The feed was parsed as its own format, so a domain declares that one.
  if (sourceFormat === feed.format) return;
  if (typeof sourceFormat === "string" && localSourceFormats().has(sourceFormat)) return;
  throw new Error(`${feed.id}: its parser wrote the undeclared source format ${sourceFormat}`);
}
