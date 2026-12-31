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
  | "refuse"
  | "hang"
  | "forget-state"
  | "other-version";

interface Ledger {
  /** Every poll it was told of, oldest first. */
  polls: string[];
}

const HOUR = 3_600_000;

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
          if (round === 1)
            return { operations: [{ operation: "recent", arguments: {} }], progress };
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
          return {
            ...emptyParseOutput(),
            ...(misdeed === "forget-state" ? {} : { state: { version, data } }),
          };
        },
      },
    },
  });
}
