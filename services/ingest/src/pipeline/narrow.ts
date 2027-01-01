import { type LeftOut, leftOut } from "@openconditions/importer-contract";
import type { CatalogFeed, RecordDraft } from "@openconditions/ingest-framework";
import type { FlowOutput } from "@openconditions/road-network";
import { factsOf } from "../domains.js";

/** What this instance keeps nothing of in a feed's answers; undefined where it keeps all. */
export const leftOutOf = (feed: CatalogFeed): LeftOut | undefined =>
  leftOut(factsOf(feed).outputs, feed.outputs);

type Component = { details?: { property?: string } };

/** A site without the components left out of it. */
export function withoutComponents(
  feature: RecordDraft,
  { properties, components }: Pick<LeftOut, "properties" | "components">,
): RecordDraft {
  const { components: stated, ...rest } = feature;
  if (!Array.isArray(stated)) return feature;
  const kept = components
    ? []
    : (stated as Component[]).filter(({ details }) => !properties.has(details?.property ?? ""));
  if (kept.length === stated.length) return feature;
  return kept.length === 0 ? rest : { ...rest, components: kept };
}

/**
 * The part of a poll its operator selected. It is taken last, from what the
 * whole answer came to: a site's reading is weighted over all its lanes, the
 * levels of service are compared and the counts are taken before anything is
 * left out, so what stays is the same whatever else is selected. What a site
 * measures (`measuredProperties`) stays a fact about the site.
 */
export function narrowed(output: FlowOutput, left: LeftOut | undefined): FlowOutput {
  if (left === undefined) return output;
  return {
    ...output,
    features:
      left.components || left.properties.size > 0
        ? output.features.map((feature) => withoutComponents(feature, left))
        : output.features,
    observations: output.observations.filter(
      (o) =>
        !left.properties.has(o["property"] as string) &&
        !(left.components && (o["subject"] as RecordDraft)["componentKey"] !== undefined),
    ),
    situations: left.situations ? [] : output.situations,
  };
}
