import type { ParseOutput } from "@openconditions/ingest-framework";
import { moveDeadlines, type SourcePublication } from "@openconditions/storage";

type StatedScope = NonNullable<NonNullable<ParseOutput["publication"]>["stated"]>;

/**
 * The stored sites and offers of a source that the poll neither states nor
 * speaks for (`stated`): their publisher is missing from the answer, or states
 * a licence nobody knows, which does not say they are gone. They stay, and lapse `graceSec` after the first
 * poll that lacked them, so a publisher that left for good leaves too; the
 * write of a record that comes back moves its expiry again. Returns their ids.
 */
export async function retainUnstated(
  publication: SourcePublication,
  sourceId: string,
  instanceId: string,
  now: string,
  output: Pick<ParseOutput, "features" | "offers"> & { offersLeftOut: boolean },
  stated: StatedScope,
): Promise<ReadonlySet<string>> {
  const { tx } = publication;
  const expiresAt = new Date(Date.parse(now) + stated.graceSec * 1000).toISOString();
  const retained = new Set<string>();
  const unlicensed = new Set(stated.unlicensed);
  if (output.offersLeftOut) {
    // A returning site loses its grace deadline on write. Its prices won't be
    // rewritten, so clear the same deadline on them before checking validity.
    // Leave independent expiry dates and the tariff's own valid_to intact.
    const held = await tx<{ id: string }[]>`
      SELECT o.id FROM conditions.offer o
        JOIN conditions.feature f ON f.id = o.record->'subject'->>'id'
       WHERE f.id = ANY(${output.features.map((f) => f["id"] as string)}::text[])
         AND f.source_id = ${sourceId} AND o.source_id = f.source_id
         AND f.instance_id = ${instanceId} AND o.instance_id = f.instance_id
         AND f.tombstoned_at IS NULL AND o.tombstoned_at IS NULL
         AND f.expires_at > ${now}::timestamptz AND o.expires_at = f.expires_at`;
    await moveDeadlines(
      publication,
      sourceId,
      "offer",
      held.map(({ id }) => ({ key: id, expiresAt: null })),
    );
  }
  for (const [cls, drafts] of [
    ["feature", output.features],
    ["offer", output.offers],
  ] as const) {
    const table = tx(`conditions.${cls}`);
    const ids = new Set(drafts.map((d) => d["id"]));
    const stored = await tx<{ id: string; site: string; lasting: boolean }[]>`
      SELECT id, expires_at IS NULL AS lasting, ${cls === "feature" ? tx`id` : tx`record->'subject'->>'id'`} AS site FROM ${table}
       WHERE source_id = ${sourceId} AND instance_id = ${instanceId} AND tombstoned_at IS NULL`;
    const unstated = stored.filter(({ id, site }) => {
      if (ids.has(id)) return false;
      // An unidentified sibling can leave the whole party out of idPrefixes.
      // A readable site still speaks for its own connectors and prices.
      if (cls === "offer") return retained.has(site);
      return unlicensed.has(site) || !stated.idPrefixes.some((prefix) => id.startsWith(prefix));
    });
    await moveDeadlines(
      publication,
      sourceId,
      cls,
      unstated.filter((r) => r.lasting).map(({ id }) => ({ key: id, expiresAt })),
    );
    for (const { id } of unstated) retained.add(id);
  }
  return retained;
}
