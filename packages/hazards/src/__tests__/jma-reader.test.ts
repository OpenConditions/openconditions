import { readFileSync } from "node:fs";
import type { AnsweredRequest, PlanDecision } from "@openconditions/ingest-framework/importer";
import { describe, expect, test } from "vitest";
import { readJmaCheckpoint, reduceJma, writeJmaCheckpoint } from "../jma/checkpoint.js";
import { JMA_DATA } from "../jma/operations.js";
import { parseJma, planJma } from "../jma/reader.js";
import { readJmaReport } from "../jma/report.js";
import { jmaSituations } from "../jma/situations.js";
import { catalogFeed } from "./helpers/hazards-feed.js";
import { sealFailures } from "./helpers/seal.js";

const AT = "2026-11-09T11:20:00Z";
const xml = (name: string) =>
  readFileSync(new URL(`./fixtures/jma/${name}.xml`, import.meta.url), "utf8");
const quake = xml("33_12_01_240613_VXSE52");
const rain = xml("VPWW55_JPTF_170922");
const message = (n: number, family: string) =>
  `20261109${String(10_000 + n).padStart(6, "0")}_0_${family}_010000`;
const index = (...messages: string[]) =>
  `<feed xmlns="http://www.w3.org/2005/Atom"><updated>2026-11-09T11:19:00Z</updated>${messages
    .map(
      (name) =>
        `<entry><id>${JMA_DATA}${name}.xml</id><link href="${JMA_DATA}${name}.xml"/></entry>`,
    )
    .join("")}</feed>`;

/** Drives a plan over documents by channel and message; returns what it asked for, round by round. */
function drive(
  product: "quakes" | "alerts",
  documents: Record<string, string>,
  state?: { version: number; asOf: string; data: Uint8Array },
) {
  const ctx = { fetchedAt: AT, reference: {}, ...(state ? { state } : {}) };
  const rounds: string[][] = [];
  const answers: AnsweredRequest[] = [];
  let round: AnsweredRequest[] = [];
  let progress: unknown;
  for (;;) {
    const step: PlanDecision = planJma(catalogFeed(`jp-jma-${product}`), round, {
      ...ctx,
      ...(progress === undefined ? {} : { progress: structuredClone(progress) }),
    });
    if (!("operations" in step)) return { rounds, answers, step };
    progress = step.progress;
    round = step.operations.map(({ operation, arguments: asked }) => {
      const name = String(asked["channel"] ?? asked["message"]);
      return {
        operation,
        arguments: asked,
        status: 200,
        fetchedAt: AT,
        body: Buffer.from(documents[name] ?? (operation === "index" ? index() : quake)),
      };
    });
    rounds.push(round.map((answer) => String(Object.values(answer.arguments)[0])));
    answers.push(...round);
  }
}

const recent = {
  version: 1,
  asOf: "2026-11-09T11:15:00Z",
  data: writeJmaCheckpoint({ native: { products: {}, areas: {} }, withheld: {} }, 1_000),
};

describe("JMA's plan", () => {
  test("reads the long index before the recent one after a gap, and only the recent one without", () => {
    expect(drive("quakes", {}).rounds).toEqual([["eqvol_l"], ["eqvol"]]);
    expect(drive("quakes", {}, recent).rounds).toEqual([["eqvol"]]);
    expect(drive("alerts", {}).rounds).toEqual([["extra_l"], ["extra"], ["eqvol_l"], ["eqvol"]]);
    expect(drive("quakes", {}, { ...recent, asOf: "2026-11-09T11:09:59Z" }).rounds).toHaveLength(2);
  });

  test("asks for each channel's reports of its own families once, sorted and in batches", () => {
    const quakes = Array.from({ length: 20 }, (_, i) => message(i, "VXSE52"));
    const { rounds, step } = drive("quakes", {
      eqvol_l: index(...quakes, message(1, "VFVO50")),
      eqvol: index(...quakes.slice(5).reverse(), message(1, "VPWW55")),
    });
    expect(rounds).toEqual([["eqvol_l"], ["eqvol"], quakes.slice(0, 16), quakes.slice(16)]);
    expect(step).toMatchObject({ finish: true });
    const warnings = drive(
      "alerts",
      {
        extra: index(message(1, "VPWW55")),
        [message(1, "VPWW55")]: rain,
        eqvol: index(message(2, "VXSE52"), message(3, "VFVO50")),
        [message(3, "VFVO50")]: xml("45_01_01_200522_VFVO50"),
      },
      recent,
    );
    expect(warnings.rounds).toEqual([
      ["extra"],
      [message(1, "VPWW55")],
      ["eqvol"],
      [message(3, "VFVO50")],
    ]);
  });

  test("states each index's clock, and names the reports it read beside one it cannot use", () => {
    const [good, bad, after] = [1, 2, 3].map((n) => message(n, "VXSE52")) as [
      string,
      string,
      string,
    ];
    const refused = drive("quakes", { eqvol: index(good, bad, after), [bad]: "<Report>" }, recent);
    expect(refused.step).toMatchObject({ read: [{ receipt: 0 }, { receipt: 2 }] });
    expect(refused.step).toHaveProperty("refuse");
    const first = planJma(catalogFeed("jp-jma-quakes"), [], {
      fetchedAt: AT,
      reference: {},
      state: recent,
    });
    const answer = {
      operation: "index",
      arguments: { channel: "eqvol" },
      status: 200,
      fetchedAt: AT,
      body: Buffer.from(index()),
    };
    const ctx = { fetchedAt: AT, reference: {}, state: recent, progress: first.progress };
    expect(planJma(catalogFeed("jp-jma-quakes"), [answer], ctx)).toEqual({
      finish: true,
      read: [{ receipt: 0, publishedAt: "2026-11-09T11:19:00.000Z" }],
    });
    const malformed = { ...answer, body: Buffer.from("<feed>") };
    expect(planJma(catalogFeed("jp-jma-quakes"), [malformed], ctx)).toEqual({
      refuse: "JMA: malformed Atom",
      read: [],
    });
  });

  test("selects no more reports than one poll may read", () => {
    const names = Array.from({ length: 1001 }, (_, i) => message(i, "VXSE52"));
    expect(drive("quakes", { eqvol: index(...names) }, recent).step).toMatchObject({
      refuse: "JMA: poll payload count ceiling",
    });
  });
});

describe("JMA's state", () => {
  const report = {
    ...readJmaReport(Buffer.from(rain), "VPWW55"),
    messageUrl: `${JMA_DATA}${message(1, "VPWW55")}.xml`,
    acquiredAt: AT,
  };
  const at = Date.parse(AT);

  test("holds a report once however many areas it names, and reads back as it was", () => {
    const lifecycle = reduceJma(undefined, [report], { at, warnings: true });
    const data = writeJmaCheckpoint(lifecycle, 32_000_000);
    expect(readJmaCheckpoint(data)).toEqual(JSON.parse(JSON.stringify(lifecycle)));
    expect(data.toString().split(JSON.stringify(report.nativeXml))).toHaveLength(2);
  });

  test("goes on without its documents: nothing ends, and the same report comes back as known", () => {
    const options = { at, warnings: true };
    const lifecycle = reduceJma(undefined, [report], options);
    const stored = JSON.parse(writeJmaCheckpoint(lifecycle, 32_000_000).toString());
    for (const held of Object.values<Record<string, unknown>>(stored.reports)) {
      held["nativeXml"] = "";
    }
    const bare = readJmaCheckpoint(Buffer.from(JSON.stringify(stored)));
    const feed = catalogFeed("jp-jma-alerts");
    const before = jmaSituations(feed, lifecycle.native, AT);
    const after = jmaSituations(feed, bare.native, AT);
    expect(before.length).toBeGreaterThan(0);
    expect(after.map((draft) => draft["id"])).toEqual(before.map((draft) => draft["id"]));
    expect(JSON.stringify(after)).not.toContain("nativeXml");
    expect(sealFailures(after)).toEqual([]);
    const again = { ...report, acquiredAt: "2026-11-09T11:30:00.000Z" };
    expect(reduceJma(bare, [again], options)).toEqual(bare);
    const other = { ...again, headline: "another" };
    expect(() => reduceJma(bare, [other], options)).toThrow("conflicting same-clock report");
  });

  test("is bounded in areas and in bytes, and refused whole beyond either", () => {
    const warnings = Array.from({ length: 20_001 }, (_, i) => ({
      ...report.warnings[0]!,
      area: String(i),
    }));
    const lifecycle = reduceJma(undefined, [{ ...report, warnings }], { at, warnings: true });
    expect(() => writeJmaCheckpoint(lifecycle, 32_000_000)).toThrow("state bound exceeded");
    const small = reduceJma(undefined, [report], { at, warnings: true });
    expect(() => writeJmaCheckpoint(small, 1_000)).toThrow("state bound exceeded");
  });

  test("forgets an earthquake's tombstone only once its reports are ignored", () => {
    const first = {
      ...readJmaReport(Buffer.from(quake), "VXSE52"),
      operational: true,
      controlAt: "2026-11-09T11:00:00Z",
    };
    const cancelled = { ...first, cancelled: true, controlAt: "2026-11-09T11:10:00Z" };
    const options = { at, warnings: false };
    const ended = reduceJma(reduceJma(undefined, [first], options), [cancelled], options);
    expect(Object.values(reduceJma(ended, [first], options).native.products)).toEqual([cancelled]);
    const later = reduceJma(ended, [first], { at: at + 31 * 86_400_000, warnings: false });
    expect(later.native.products).toEqual({});
  });

  test("takes no report of the future", () => {
    const body = quake.replace(/<DateTime>[^<]+</, "<DateTime>2026-11-09T11:25:01Z<");
    const answers = [
      {
        operation: "report",
        arguments: { message: message(1, "VXSE52") },
        status: 200,
        fetchedAt: AT,
        body: Buffer.from(body),
      },
    ];
    expect(() =>
      parseJma(catalogFeed("jp-jma-quakes"), {}, { fetchedAt: AT, reference: {}, answers }),
    ).toThrow("future report revision clock");
  });
});
