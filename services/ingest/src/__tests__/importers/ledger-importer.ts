import {
  defineImporter,
  emptyParseOutput,
  type Importer,
  type PlanDecision,
} from "@openconditions/ingest-framework/importer";

/** What the test tells the reader to do, in a public field of the feed. */
export type Misdeed =
  | "undeclared"
  | "stray-argument"
  | "never-received"
  | "future-window"
  | "twice"
  | "too-many"
  | "endless"
  | "gap"
  | "leaves-out"
  | "refuse"
  | "misquote"
  | "hang"
  | "forget-state"
  | "other-version";

interface Ledger {
  /** Every poll it was told of, oldest first. */
  polls: string[];
}

const HOUR = 3_600_000;

/** An earthquake an answer names under `quakes`, in force for an hour. */
const quake = (feed: { id: string; format: string }, id: string, fetchedAt: string) => ({
  id: `oc:situation:${feed.id}:${id}`,
  class: "situation",
  kind: "natural_hazard",
  type: "earthquake",
  temporality: "live",
  planned: false,
  certainty: "observed",
  severity: { label: "unknown" },
  headline: [{ lang: "en", text: id }],
  validity: { status: "active" },
  effects: [],
  details: { kind: "natural_hazard", v: 1 },
  location: {
    geometry: { type: "Point", coordinates: [174, -41] },
    extent: "point",
    geometryOrigin: "source",
    fuzziness: "exact",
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
  freshness: { fetchedAt, expiresAt: new Date(Date.parse(fetchedAt) + HOUR).toISOString() },
});

/**
 * A reader in GeoNet's place, whose state lists the polls it has seen. It
 * writes and reads the versions it is built with, so a test can put one after
 * another in charge of the same state.
 */
export function ledger(state: { version: number; reads: number[] }): Importer {
  return defineImporter({
    family: "hazards/geonet",
    slots: {
      "hazards/geonet": {
        state,
        plan: (feed, answers, ctx): PlanDecision => {
          const [misdeed] = (feed.extrasAllow ?? []) as Misdeed[];
          const round = ((ctx.progress as { round: number } | undefined)?.round ?? 0) + 1;
          const progress = { round };
          const at = Date.parse(ctx.fetchedAt);
          const iso = (ms: number) => new Date(ms).toISOString();
          const window = (from: number, to: number) => ({
            operation: "window",
            arguments: { start: iso(from), end: iso(to) },
          });
          const detail = (item: string) => ({ operation: "detail", arguments: { item } });
          const whole = window(at - 72 * HOUR, at);
          if (misdeed === "leaves-out") return { finish: true, lacks: "1 of 2 is left out" };
          if (round === 1)
            return { operations: [{ operation: "recent", arguments: {} }], progress };
          if (misdeed === "misquote") {
            return { finish: true, read: [{ receipt: 0, publishedAt: iso(at + HOUR) }] };
          }
          if (misdeed === "endless") {
            return { operations: [window(at - round * 1000, at)], progress };
          }
          if (round === 2) {
            switch (misdeed) {
              case "undeclared":
                return { operations: [whole, { operation: "delete", arguments: {} }], progress };
              case "stray-argument":
                return { operations: [{ operation: "recent", arguments: { url: "x" } }], progress };
              case "never-received":
                return { operations: [detail("2026p000001"), detail("2026p999999")], progress };
              case "future-window":
                return { operations: [window(at - HOUR, at + HOUR)], progress };
              case "twice":
                return { operations: [whole, whole], progress };
              case "too-many":
                return {
                  operations: Array.from({ length: 65 }, (_, i) =>
                    window(at - HOUR - i * 1000, at),
                  ),
                  progress,
                };
              case "gap":
                return {
                  operations: [window(at - 72 * HOUR, at - 10 * HOUR), window(at - 9 * HOUR, at)],
                  progress,
                };
              case "refuse":
                return { operations: [detail("2026p000001"), detail("2026p000002")], progress };
              case "hang":
                for (;;);
              default:
                return { operations: [whole, detail("2026p000001")], progress };
            }
          }
          if (misdeed === "refuse") {
            return { refuse: "the second answer is no event", read: [{ receipt: 0 }] };
          }
          if (answers.length === 0) throw new Error("a round without the answers it asked for");
          return { finish: true };
        },
        full: (feed, _payloads, ctx) => {
          const [misdeed] = (feed.extrasAllow ?? []) as Misdeed[];
          const held = ctx.state
            ? (JSON.parse(Buffer.from(ctx.state.data).toString()) as Ledger)
            : { polls: [] };
          const data = Buffer.from(JSON.stringify({ polls: [...held.polls, ctx.fetchedAt] }));
          const version = misdeed === "other-version" ? state.version + 1 : state.version;
          const told = (ctx.answers ?? []).map(
            ({ body }) =>
              JSON.parse(String(body ?? "{}")) as {
                quakes?: string[];
                ended?: string[];
                /** Ends what only the state names. */
                recall?: true;
              },
          );
          const ended = [
            ...new Set(
              told.flatMap((answer) => (answer.recall ? held.polls : (answer.ended ?? []))),
            ),
          ];
          const quakes = [...new Set(told.flatMap((answer) => answer.quakes ?? []))];
          return {
            ...emptyParseOutput(),
            situations: quakes.map((id) => quake(feed, id, ctx.fetchedAt)),
            ...(ended.length > 0 ? { ended } : {}),
            ...(misdeed === "forget-state" ? {} : { state: { version, data } }),
          };
        },
      },
    },
  });
}
