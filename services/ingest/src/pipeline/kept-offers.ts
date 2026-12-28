import type { RecordDraft } from "@openconditions/ingest-framework";
import type postgres from "postgres";

/** What a poll that could not read its offers does with the stored ones. */
export interface KeptOffers {
  /** The poll's features, their connectors naming the kept offers again. */
  features: RecordDraft[];
  /** The stored offers that end with this poll: their validity is over, or their site left. */
  ended: string[];
}

type Component = RecordDraft & { key?: string; details?: RecordDraft };

const componentsOf = (value: unknown): Component[] =>
  Array.isArray(value) ? (value as Component[]) : [];

const refsOf = (component: Component | undefined): string[] => {
  const refs = component?.details?.["tariffRefs"];
  return Array.isArray(refs) ? refs.filter((ref) => typeof ref === "string") : [];
};

/** `feature` with its components naming the kept offers their stored selves named. */
function withKeptRefs(
  feature: RecordDraft,
  stored: readonly Component[],
  kept: ReadonlySet<string>,
): RecordDraft {
  const before = new Map(stored.map((c) => [c.key, refsOf(c)]));
  let changed = false;
  const components = componentsOf(feature["components"]).map((component) => {
    const own = refsOf(component);
    // In their stored order, so a component that says what it said hashes alike.
    const still = (before.get(component.key) ?? []).filter(
      (ref) => kept.has(ref) || own.includes(ref),
    );
    const refs = [...new Set([...still, ...own])];
    if (refs.length === own.length) return component;
    changed = true;
    return { ...component, details: { ...component.details, tariffRefs: refs } };
  });
  return changed ? { ...feature, components } : feature;
}

/**
 * Settles the stored offers of a source whose poll went on without the role
 * they are read from: absence says nothing of them. One still valid at `now`
 * stays as it is, neither restated nor extended, and the components that named
 * it name it again. One whose validity is over ends, and so does one whose
 * site the poll no longer states when the poll states every site
 * (`featuresComplete`). An offer the poll does state is left to the write.
 * Runs in the publication's transaction, under the source's lock.
 */
export async function keepStoredOffers(
  tx: postgres.TransactionSql,
  sourceId: string,
  instanceId: string,
  now: string,
  output: { features: RecordDraft[]; offers: readonly RecordDraft[] },
  featuresComplete: boolean,
): Promise<KeptOffers> {
  const stated = new Set(output.offers.map((o) => o["id"]));
  const sites = new Set(output.features.map((f) => f["id"]));
  const stored = await tx<{ id: string; site: string | null; valid: boolean }[]>`
    SELECT id, record->'subject'->>'id' AS site,
           (expires_at IS NULL OR expires_at > ${now}::timestamptz)
             AND (valid_to IS NULL OR valid_to > ${now}::timestamptz) AS valid
      FROM conditions.offer
     WHERE source_id = ${sourceId} AND instance_id = ${instanceId} AND tombstoned_at IS NULL`;
  const kept = new Set<string>();
  const priced = new Set<string>();
  const ended: string[] = [];
  for (const { id, site, valid } of stored) {
    if (stated.has(id)) continue;
    if (!valid || (featuresComplete && !sites.has(site))) {
      ended.push(id);
      continue;
    }
    kept.add(id);
    if (site !== null && sites.has(site)) priced.add(site);
  }
  if (priced.size === 0) return { features: output.features, ended };

  const rows = await tx<{ id: string; components: unknown }[]>`
    SELECT id, record->'components' AS components FROM conditions.feature
     WHERE id = ANY(${[...priced]}::text[]) AND source_id = ${sourceId} AND tombstoned_at IS NULL`;
  const before = new Map(rows.map((r) => [r.id, componentsOf(r.components)]));
  return {
    features: output.features.map((feature) => {
      const components = before.get(feature["id"] as string);
      return components === undefined ? feature : withKeptRefs(feature, components, kept);
    }),
    ended,
  };
}
