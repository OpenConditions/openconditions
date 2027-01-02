import type { RecordDraft } from "./parse-output.js";

/** What stands for an address in a text, so that no text is left empty and a reader sees the gap. */
const REMOVED = "[…]";

/** Each part is bounded, so that a long text without an address costs no more than its length. */
const ADDRESS = /[\p{L}\p{N}._%+'-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}{2,24}/gu;

/**
 * The fields of a draft that hold a publisher's words: every localised text, and
 * the prose the model keeps as a plain string. The rest are codes, ids, which
 * must not change (the `sender` of a CAP message is part of its id), and web
 * addresses.
 */
const PROSE = new Set(["text", "sourceText", "note", "value", "street"]);

/** What a draft holds no words of a comment in: its credit is given as the publisher asks. */
const OTHERS = new Set(["provenance", "freshness", "geometry"]);

function clear(holder: Record<string, unknown> | unknown[], within = false): void {
  for (const [key, value] of Object.entries(holder)) {
    if (typeof value === "string") {
      if ((within || PROSE.has(key)) && value.includes("@"))
        (holder as Record<string, unknown>)[key] = value.replace(ADDRESS, REMOVED);
    } else if (typeof value === "object" && value !== null && !OTHERS.has(key)) {
      // A source's tokens are its own words for what the record says.
      clear(value as Record<string, unknown>, within || key === "tokens");
    }
  }
}

/**
 * Takes e-mail addresses out of what publishers write into comments and
 * descriptions: they may be a person's, and nobody needs them on a map.
 * {@link defineImporter} does so with every decode, so no reader has to.
 */
export function withoutAddresses<T extends { observations: RecordDraft[] }>(output: T): T {
  const { situations, features, offers } = output as Partial<Record<string, RecordDraft[]>>;
  for (const drafts of [situations, features, offers])
    drafts?.forEach((draft) => void clear(draft));
  // A reading says what it says in its result; a flow poll has hundreds of thousands.
  for (const { result } of output.observations)
    if (typeof result === "object" && result !== null) clear(result as Record<string, unknown>);
  return output;
}
