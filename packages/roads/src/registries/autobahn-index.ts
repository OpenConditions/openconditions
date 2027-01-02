import { jsonOf } from "@openconditions/ingest-framework/importer";
import type { AutobahnRoad } from "../auxiliary.js";

/**
 * The roads of the Autobahn index, each once: the published list contains
 * stray white space, e.g. `"A60 "` beside `"A60"`.
 */
export function readAutobahnIndex(body: Buffer): AutobahnRoad[] {
  const { roads } = jsonOf(body, "the road index") as { roads?: unknown };
  const names = (Array.isArray(roads) ? roads : []).flatMap((name: unknown) =>
    typeof name === "string" && name.trim() !== "" ? [name.trim()] : [],
  );
  return [...new Set(names)].map((road) => ({ road }));
}
