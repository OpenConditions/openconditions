import {
  type Catalog,
  type CatalogFeed,
  type RightsDeclaration,
  resolveAttribution,
} from "@openconditions/ingest-framework";
import type { SourceEntry } from "@openconditions/storage";

/**
 * Every source the catalogue states rights for: the feeds it offers, active,
 * and the ones it does not, inactive, whose stored records still follow their
 * rights as they are now. Those are disabled feeds, the children a catalogue
 * no longer approves (a disabled one's included) and the parents captured
 * display credits name. A source no layer holds any more is not listed: its
 * row keeps the rights last known. Whether the operator approved a feed is
 * recorded apart from this (`source_approval`). An entry declares what every
 * definition of its id does: where a feed is offered and its retired twin, or the
 * release's own definition of a feed the instance defines itself, says otherwise,
 * both count.
 * An attribution's `{year}` is the year of `at`, the boot that syncs them:
 * the stored credit is only the fallback of a reading that carries none.
 */
export function catalogueSources(catalog: Catalog, at: Date = new Date()): SourceEntry[] {
  const offered = new Set(catalog.feeds.map((feed) => feed.id));
  const definitions = new Map<string, CatalogFeed[]>();
  for (const feed of [
    ...catalog.feeds,
    ...catalog.discovered,
    ...catalog.disabled,
    ...catalog.retired,
    ...catalog.sources,
    ...catalog.overridden,
  ]) {
    const known = definitions.get(feed.id);
    if (known) known.push(feed);
    else definitions.set(feed.id, [feed]);
  }
  return [...definitions.values()].flatMap((all) => {
    const [feed] = all;
    if (feed === undefined) return [];
    return [
      {
        ...feed,
        declarations: all.map(declarationOf),
        attribution: resolveAttribution(feed.attribution, at),
        active: offered.has(feed.id),
      },
    ];
  });
}

const declarationOf = ({ rights, evidence, terms }: CatalogFeed): RightsDeclaration => ({
  rights,
  evidence,
  ...(terms?.notice === undefined ? {} : { notice: terms.notice }),
});
