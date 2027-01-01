import {
  defineImporter,
  emptyParseOutput,
  type RecordDraft,
} from "@openconditions/ingest-framework/importer";

/**
 * A format nobody has: an index of road closures by number, and a document for
 * each. Its reader asks for the documents once it has read the index, and keeps
 * nothing between polls.
 */
interface Closure {
  road: string;
  at: [number, number];
  over?: true;
}

export const closure = (
  feed: { id: string; format: string },
  id: string,
  { road, at }: Closure,
  fetchedAt: string,
): RecordDraft => ({
  id: `oc:situation:${feed.id}:${id}`,
  class: "situation",
  kind: "closure",
  type: "closure",
  subtype: "full",
  temporality: "live",
  planned: false,
  certainty: "observed",
  severity: { label: "major", source: "derived" },
  headline: [{ lang: "en", text: `${road} closed` }],
  validity: { status: "active" },
  effects: [],
  details: { kind: "closure", v: 1 },
  location: {
    geometry: { type: "Point", coordinates: at },
    extent: "point",
    geometryOrigin: "source",
    fuzziness: "exact",
    roads: [{ ref: road }],
  },
  provenance: {
    origin: "feed",
    sourceId: feed.id,
    sourceFormat: feed.format,
    accessMode: "bulk",
    recordId: id,
    attribution: { provider: "payload claim", license: "payload claim" },
    privacy: { class: "authoritative" },
  },
  freshness: { fetchedAt },
});

export default defineImporter({
  family: "roads/demo",
  slots: {
    "roads/demo": {
      plan(_feed, answers) {
        const [first] = answers;
        if (first === undefined) return { operations: [{ operation: "index", arguments: {} }] };
        const ids = first.operation === "index" ? String(first.body).split("\n") : [];
        const operations = ids
          .filter(Boolean)
          .map((id) => ({ operation: "item", arguments: { id } }));
        return operations.length > 0 ? { operations } : { finish: true };
      },
      full(feed, _payloads, { answers = [], fetchedAt }) {
        const out = emptyParseOutput();
        const ended: string[] = [];
        for (const { operation, arguments: asked, body } of answers) {
          if (operation !== "item") continue;
          const id = String(asked["id"]);
          const read = JSON.parse(String(body)) as Closure;
          if (read.over) ended.push(id);
          else out.situations.push(closure(feed, id, read, fetchedAt));
        }
        return { ...out, ...(ended.length > 0 ? { ended } : {}) };
      },
    },
  },
});
