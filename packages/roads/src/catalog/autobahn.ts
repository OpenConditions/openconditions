import path from "node:path";
import { type ChildFeed, registryResolver } from "@openconditions/ingest-framework";
import { AUTOBAHN_INDEX, type AutobahnRoad } from "../auxiliary.js";
import { roadChildren } from "./child-schema.js";
import autobahnSnapshot from "./snapshots/autobahn-index.json" with { type: "json" };

const RESOLVER_ID = "autobahn-index";

/**
 * The three event services, with a per-service poll cadence. Roadworks is by far
 * the largest (~170 items on the A4 alone vs. a handful of warnings), but it is
 * planned work: the schedules shift over weeks, not minutes, so polling it at a
 * third of the incident rate keeps the extra fetch volume roughly flat while
 * still catching same-day changes.
 */
const AUTOBAHN_SERVICES = [
  { name: "warning", cadenceSec: 300 },
  { name: "closure", cadenceSec: 300 },
  { name: "roadworks", cadenceSec: 900 },
] as const;

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * One child per (road × service), named `<road>-<service>` (e.g.
 * `a1-warning`), each road's services under the index the parent names.
 * Children state no licence of their own, so each inherits the parent's
 * licence and its reviewed terms, and with them its approval: that covers the
 * parent's own API alone, so a road that would lead out of it is refused.
 */
function children(index: string, roads: readonly AutobahnRoad[]): ChildFeed[] {
  // Each road sits under the index path, written with or without its trailing slash.
  const base = new URL(index);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const found = roads.flatMap(({ road }) =>
    AUTOBAHN_SERVICES.map((service): ChildFeed => {
      const path = `${encodeURIComponent(road)}/services/${service.name}`;
      const url = new URL(path, base);
      if (url.origin !== base.origin || url.pathname !== `${base.pathname}${path}`) {
        throw new Error(`${RESOLVER_ID}: ${JSON.stringify(road)} is no road under ${index}`);
      }
      return {
        qualifier: `${slug(road)}-${service.name}`,
        name: `Autobahn ${road} — ${service.name}`,
        endpoints: { main: { url: url.href, cadenceSec: service.cadenceSec } },
        selectionState: "approved",
      };
    }),
  );
  return roadChildren(found);
}

export const autobahnIndexResolver = registryResolver({
  id: RESOLVER_ID,
  snapshotPath: path.resolve(import.meta.dirname, "snapshots/autobahn-index.json"),
  snapshot: roadChildren(autobahnSnapshot),
  operation: AUTOBAHN_INDEX,
  children,
});
