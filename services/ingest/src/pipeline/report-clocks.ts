import type { OutputFacts } from "@openconditions/importer-contract";
import { sourceRecordId } from "@openconditions/model";
import type { SourcePublication } from "@openconditions/storage";

type Clocks = NonNullable<OutputFacts["clocks"]>;
type Accepted = Clocks["items"][number] & { published: string };

/** The item id that holds the clock of a whole answer. */
const WHOLE = "";

/**
 * Refuses a poll whose answer, or one item of it, is older than what was
 * accepted before, or changed while its clock stood still; an item may be
 * given a new expiry by a newer answer alone. What it accepts it keeps, for
 * good, but of an erased record, which the clock would name, nothing. Runs in the
 * publication's transaction, under the source's lock, before anything of the poll
 * is written.
 */
export async function advanceClocks(
  publication: Pick<SourcePublication, "tx" | "erasures">,
  sourceId: string,
  stated: Clocks,
): Promise<void> {
  const { tx } = publication;
  const erasures = await publication.erasures();
  const items = stated.items.filter(
    ({ id }) => !erasures.names(sourceRecordId("situation", sourceId, id)),
  );
  const clocks = { ...stated, items };
  const rows = await tx<Accepted[]>`
    SELECT item_id AS id, sent, published, content, expiry FROM conditions.report_clock
     WHERE source_id = ${sourceId}
       AND item_id = ANY(${[WHOLE, ...clocks.items.map(({ id }) => id)]}::text[])`;
  const accepted = new Map(rows.map((row) => [row.id, row]));
  const before = accepted.get(WHOLE);
  if (before && Date.parse(clocks.published) < Date.parse(before.published)) {
    throw new Error(
      `${sourceId}: an answer of ${clocks.published} after one of ${before.published}`,
    );
  }
  for (const item of clocks.items) {
    const old = accepted.get(item.id);
    if (!old) continue;
    const ahead = Date.parse(item.sent) - Date.parse(old.sent);
    const extended = Date.parse(clocks.published) > Date.parse(old.published);
    const changed = item.content !== old.content || (item.expiry !== old.expiry && !extended);
    if (ahead < 0 || (ahead === 0 && changed)) {
      throw new Error(`${sourceId}: regressed or conflicting item ${item.id}`);
    }
  }
  const whole = { id: WHOLE, sent: clocks.published, content: "", expiry: "" };
  for (const { id, sent, content, expiry } of [...clocks.items, whole]) {
    await tx`INSERT INTO conditions.report_clock
      (source_id, item_id, sent, published, content, expiry)
      VALUES (${sourceId}, ${id}, ${sent}, ${clocks.published}, ${content}, ${expiry})
      ON CONFLICT (source_id, item_id) DO UPDATE SET sent = EXCLUDED.sent,
        published = EXCLUDED.published, content = EXCLUDED.content, expiry = EXCLUDED.expiry`;
  }
}
