import type { ParseOutput } from "@openconditions/ingest-framework";
import type postgres from "postgres";

type StatedScope = NonNullable<NonNullable<ParseOutput["publication"]>["stated"]>;

/**
 * The stored sites and offers of a source that the poll neither states nor
 * speaks for (`stated`): their publisher is missing from the answer, or their
 * row in it is unreadable, which does not say they are gone. They stay, and lapse `graceSec` after the first
 * poll that lacked them, so a publisher that left for good leaves too; the
 * write of a record that comes back moves its expiry again. Runs in the
 * publication's transaction, under the source's lock, and returns their ids.
 */
export async function retainUnstated(
  tx: postgres.TransactionSql,
  sourceId: string,
  instanceId: string,
  now: string,
  output: Pick<ParseOutput, "features" | "offers"> & { offersLeftOut: boolean },
  stated: StatedScope,
): Promise<ReadonlySet<string>> {
  const expiresAt = new Date(Date.parse(now) + stated.graceSec * 1000).toISOString();
  const retained = new Set<string>();
  const unread = new Set(stated.unread);
  if (output.offersLeftOut) {
    // A returning site loses its grace deadline on write. Its prices won't be
    // rewritten, so clear the same deadline on them before checking validity.
    // Leave independent expiry dates and the tariff's own valid_to intact.
    await tx`
      UPDATE conditions.offer o
         SET expires_at = NULL, record = o.record #- '{freshness,expiresAt}'
        FROM conditions.feature f
       WHERE f.id = o.record->'subject'->>'id'
         AND f.id = ANY(${output.features.map((f) => f["id"] as string)}::text[])
         AND f.source_id = ${sourceId} AND o.source_id = f.source_id
         AND f.instance_id = ${instanceId} AND o.instance_id = f.instance_id
         AND f.tombstoned_at IS NULL AND o.tombstoned_at IS NULL
         AND f.expires_at > ${now}::timestamptz AND o.expires_at = f.expires_at`;
  }
  for (const [cls, drafts] of [
    ["feature", output.features],
    ["offer", output.offers],
  ] as const) {
    const table = tx(`conditions.${cls}`);
    const ids = new Set(drafts.map((d) => d["id"]));
    const stored = await tx<{ id: string; site: string }[]>`
      SELECT id, ${cls === "feature" ? tx`id` : tx`record->'subject'->>'id'`} AS site FROM ${table}
       WHERE source_id = ${sourceId} AND instance_id = ${instanceId} AND tombstoned_at IS NULL`;
    const unstated = stored
      .filter(({ id, site }) => {
        if (ids.has(id)) return false;
        // Without prices, only offers of sites already in grace share their deadline.
        // An unreadable sibling can leave the whole party out of idPrefixes.
        if (cls === "offer" && output.offersLeftOut) return retained.has(site);
        return unread.has(site) || !stated.idPrefixes.some((prefix) => id.startsWith(prefix));
      })
      .map((r) => r.id);
    if (unstated.length === 0) continue;
    await tx`
      UPDATE ${table}
         SET expires_at = ${expiresAt}::timestamptz,
             record = jsonb_set(record, '{freshness,expiresAt}', to_jsonb(${expiresAt}::text))
       WHERE id = ANY(${unstated}::text[]) AND expires_at IS NULL`;
    for (const id of unstated) retained.add(id);
  }
  return retained;
}
