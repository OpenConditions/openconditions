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

/** `component` naming `refs` and no other offer. */
function withRefs(component: Component, refs: readonly string[]): Component {
  const own = refsOf(component);
  if (refs.length === own.length && refs.every((ref, i) => ref === own[i])) return component;
  const { tariffRefs: _refs, ...details } = component.details ?? {};
  return {
    ...component,
    details: { ...details, ...(refs.length === 0 ? {} : { tariffRefs: refs }) },
  };
}

/** `feature` with the references `refs` gives each of its components. */
function mapRefs(feature: RecordDraft, refs: (component: Component) => string[]): RecordDraft {
  const before = componentsOf(feature["components"]);
  const components = before.map((component) => withRefs(component, refs(component)));
  return components.some((c, i) => c !== before[i]) ? { ...feature, components } : feature;
}

/** A connector can only name a tariff published for its own site. */
function offerSites(offers: readonly RecordDraft[]) {
  return new Map(offers.map((offer) => [offer["id"], (offer["subject"] as RecordDraft)?.["id"]]));
}

/**
 * The features of a poll whose components name offers it could not read
 * (`offersNamedOnly`), naming only those it holds.
 */
export function dropUnheldRefs(
  features: readonly RecordDraft[],
  offers: readonly RecordDraft[],
): RecordDraft[] {
  const held = offerSites(offers);
  return features.map((f) =>
    mapRefs(f, (c) => refsOf(c).filter((ref) => held.get(ref) === f["id"])),
  );
}

/**
 * Settles the stored offers of a source whose poll went on without the role
 * they are read from: absence says nothing of them. One still valid at `now`
 * stays as it is, neither restated nor extended, and the components that named
 * it name it again, unless the poll says which offers its components name
 * (`offersNamedOnly`): then those alone do, so a component that moved to
 * another tariff goes without a price until that tariff is read. An offer
 * whose validity is over ends; so does one whose site the poll no longer
 * states when the poll states every site (`featuresComplete`), and one that
 * the last component naming it, of a site the poll restates, names no more.
 * An offer the poll does state is left to the write. Runs in the
 * publication's transaction, under the source's lock.
 */
export async function keepStoredOffers(
  tx: postgres.TransactionSql,
  sourceId: string,
  {
    instanceId,
    now,
    retained,
  }: { instanceId: string; now: string; retained?: ReadonlySet<string> },
  output: {
    features: RecordDraft[];
    offers: readonly RecordDraft[];
    offersNamedOnly?: boolean | undefined;
  },
  featuresComplete: boolean,
): Promise<KeptOffers> {
  const stated = offerSites(output.offers);
  const sites = new Set(output.features.map((f) => f["id"]));
  const stored = await tx<{ id: string; site: string | null; valid: boolean }[]>`
    SELECT id, record->'subject'->>'id' AS site,
           (expires_at IS NULL OR expires_at > ${now}::timestamptz)
             AND (valid_to IS NULL OR valid_to > ${now}::timestamptz) AS valid
      FROM conditions.offer
     WHERE source_id = ${sourceId} AND instance_id = ${instanceId} AND tombstoned_at IS NULL`;
  const standing = new Map<string, string>();
  const priced = new Set<string>();
  const retainedSites = new Set<string>();
  const ended: string[] = [];
  for (const { id, site, valid } of stored) {
    if (stated.has(id)) continue;
    if (site !== null && retained?.has(site)) {
      if (!valid) {
        ended.push(id);
        retainedSites.add(site);
      }
      continue;
    }
    if (!valid || (featuresComplete && !sites.has(site))) {
      ended.push(id);
      continue;
    }
    if (site !== null && sites.has(site)) {
      standing.set(id, site);
      priced.add(site);
    }
  }

  const rows =
    priced.size === 0
      ? []
      : await tx<{ id: string; components: unknown }[]>`
          SELECT id, record->'components' AS components FROM conditions.feature
           WHERE id = ANY(${[...priced]}::text[]) AND source_id = ${sourceId}
             AND instance_id = ${instanceId} AND tombstoned_at IS NULL`;
  const before = new Map(
    rows.map((r) => [
      r.id,
      new Map(componentsOf(r.components).map((c) => [c.key, refsOf(c)] as const)),
    ]),
  );
  const features = output.features.map((feature) => {
    const site = feature["id"] as string;
    const previous = before.get(site);
    return mapRefs(feature, (component) => {
      const own = refsOf(component);
      if (output.offersNamedOnly)
        return own.filter((ref) => standing.get(ref) === site || stated.get(ref) === site);
      // In their stored order, so a component that says what it said hashes alike.
      const still = (previous?.get(component.key) ?? []).filter(
        (ref) => standing.get(ref) === site || own.includes(ref),
      );
      return [...new Set([...still, ...own])];
    });
  });

  // An offer no component ever named is the site's own, and stays with it.
  const named = new Set([...before.values()].flatMap((refs) => [...refs.values()].flat()));
  const names = new Set(
    features.flatMap((f) => componentsOf(f["components"]).flatMap((c) => refsOf(c))),
  );
  for (const id of standing.keys()) if (named.has(id) && !names.has(id)) ended.push(id);

  if (retainedSites.size > 0) {
    // Reissue only sites that lose a reference. Keep their original grace
    // deadline and let the normal writer validate, revise and journal them.
    const lost = new Set(ended);
    const retainedRows = await tx<{ draft: RecordDraft }[]>`
      SELECT record - '{canonicalId,domain,revision,recordedAt,contentHash}'::text[]
                    #- '{provenance,instanceId}' AS draft
        FROM conditions.feature
       WHERE id = ANY(${[...retainedSites]}::text[]) AND source_id = ${sourceId}
         AND instance_id = ${instanceId} AND tombstoned_at IS NULL
         AND expires_at > ${now}::timestamptz`;
    for (const { draft } of retainedRows) {
      const updated = mapRefs(draft, (c) => refsOf(c).filter((ref) => !lost.has(ref)));
      if (updated !== draft) features.push(updated);
    }
  }
  return { features, ended };
}
