import type { Done } from "@openconditions/importer-contract";
import { describe, expect, it, vi } from "vitest";
import { latestInstant } from "../importers/clocks.js";
import { decode } from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import { repoFeed } from "./helpers/catalog.js";
import { servedBy } from "./helpers/releases.js";

const FETCHED = "2026-12-31T12:00:00.000Z";
const AHEAD = "2099-01-01T00:00:00Z";
const feed = repoFeed("es-minetur-fuel");

/** Decodes an answer that says these facts and readings, whatever its payload is. */
function answering(facts: Done["facts"], observations: Record<string, unknown>[] = []) {
  const runner = {
    artifact: async (family: string) => ({
      family,
      digest: "0".repeat(64),
      slots: servedBy("fuel/minetur"),
    }),
    run: async () => ({
      done: { type: "done", invocation: "x", seq: 0, facts, counts: {}, skips: { malformed: 1 } },
      records: {
        situations: [],
        features: [],
        offers: [],
        revisions: [],
        items: [],
        observations,
      },
      artifacts: new Map(),
    }),
  } as unknown as ImporterRunner;
  return decode(runner, {
    feed,
    mode: "full",
    facts: { fetchedAt: FETCHED, cadenceSec: 300 },
    payloads: { main: [] },
  });
}
const publication = { featuresComplete: true, offersComplete: true, statesComplete: true };
const item = { id: "a", content: "x", expiry: FETCHED };

describe("a publisher's clock", () => {
  it.each<[string, (at: string) => Done["facts"]]>([
    ["of the whole answer", (at) => ({ clocks: { published: at, items: [] } })],
    [
      "of one of its items",
      (at) => ({ clocks: { published: FETCHED, items: [{ ...item, sent: at }] } }),
    ],
    ["of its publication", (at) => ({ publication: { ...publication, sourcePublishedAt: at } })],
    ["of a dated snapshot", (at) => ({ situationsPublishedAt: at })],
  ])("%s is refused far ahead or unreadable, whatever its format is", async (_what, facts) => {
    await expect(answering(facts(AHEAD))).rejects.toThrow(/lies in the future/);
    await expect(answering(facts("yesterday"))).rejects.toThrow(/cannot be read/);
    await expect(answering(facts(FETCHED))).resolves.toBeDefined();
  });

  it("may run a little ahead, and be newer than the start of a long poll", () => {
    const now = Date.parse(FETCHED) + 20 * 60_000;
    expect(latestInstant(FETCHED, now)).toBe(now + 5 * 60_000);
    // A replayed poll is judged as if it were its time, where that is later.
    expect(latestInstant(AHEAD, now)).toBe(Date.parse(AHEAD) + 5 * 60_000);
  });
});

describe("a reading dated ahead", () => {
  const reading = (id: string, phenomenonTime: object, temporality = "live") => ({
    id,
    temporality,
    phenomenonTime,
    provenance: { sourceFormat: "minetur" },
  });

  it("is left out and counted, and the others of its answer stand", async () => {
    vi.useFakeTimers({ now: new Date(FETCHED) });
    try {
      const { output, skipped } = await answering({}, [
        reading("now", { instant: FETCHED }),
        reading("soon", { instant: "2026-12-31T12:04:00Z" }),
        reading("later", { instant: "2026-12-31T12:06:00Z" }),
        reading("far", { start: AHEAD, end: AHEAD }),
        reading("expected", { start: AHEAD }, "forecast"),
      ]);
      expect(output.observations.map(({ id }) => id)).toEqual(["now", "soon", "expected"]);
      expect(skipped).toEqual({ malformed: 3 });
    } finally {
      vi.useRealTimers();
    }
  });
});
