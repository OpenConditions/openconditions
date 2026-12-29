import { readFileSync } from "node:fs";
import type { FetchFn } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { breaches, healthOf, healthProblems, losses, qualifyIrve } from "../ops/qualify-irve.js";

const fixture = (name: string) =>
  readFileSync(
    new URL(`../../../../packages/charging/src/__tests__/fixtures/${name}`, import.meta.url),
    "utf8",
  );

const site = (id: string, components: Record<string, unknown>[], at: unknown = [2.35, 48.86]) => ({
  id,
  location: { geometry: { type: "Point", coordinates: at } },
  components,
});
const evse = (key: string) => ({ key, kind: "evse", details: { evseId: key } });
const plug = (evseKey: string, tariffRefs?: string[]) => ({
  key: `${evseKey}/2`,
  parentKey: evseKey,
  kind: "connector",
  details: { ...(tariffRefs ? { tariffRefs } : {}) },
});
const status = (featureId: string, componentKey: string) => ({
  subject: { kind: "feature", featureId, componentKey },
  property: componentKey.includes("/") ? "charging.connector_status" : "charging.evse_status",
});
const offer = (id: string, featureId: string) => ({
  id,
  subject: { kind: "feature", id: featureId },
});
const kinds = (found: string[]) => found.map((line) => line.split(":")[0]);

describe("what a consumer of charging sites relies on", () => {
  const sound = site("a", [evse("E1"), plug("E1", ["t"])]);
  const offers = [offer("t", "a")];
  const found = (features: object[], observations: object[] = [], stated: object[] = offers) =>
    breaches({ features, observations, offers: stated } as Parameters<typeof breaches>[0]);

  it("holds for sound records", () => {
    expect(found([sound], [status("a", "E1"), status("a", "E1/2")])).toEqual([]);
  });

  it("names each kind of breach once, with its count and an example", () => {
    expect(found([sound, sound])).toContain("two sites of one id: 1, e.g. a");
    expect(kinds(found([sound, site("b", [evse("E1")])]))).toEqual([
      "an EVSE id on two charge points",
    ]);
    for (const at of [null, [200, 48], [47.99, 47.99], ["x", "y"]]) {
      expect(kinds(found([site("b", [evse("E2")], at)]))).toEqual([
        "a site without a usable position",
      ]);
    }
    expect(kinds(found([site("b", [])]))).toEqual(["a site without a charge point"]);
    expect(kinds(found([site("b", [evse("E2"), plug("E3")])]))).toEqual([
      "a connector without its charge point",
    ]);
    expect(kinds(found([sound], [], [offer("t", "b")]))).toEqual([
      "a connector naming a tariff its site does not offer",
    ]);
    expect(found([sound], [status("a", "E9"), status("z", "E1")])).toEqual([
      "a status without its component: 2, e.g. a E9",
    ]);
    expect(kinds(found([sound], [status("a", "E1"), status("a", "E1")]))).toEqual([
      "two statuses of one component",
    ]);
  });
});

describe("counts against a baseline", () => {
  const before = { sites: 100, evses: 200, statuses: 50, offers: 10 };

  it("reports a loss of more than a tenth only", () => {
    expect(losses({ ...before, sites: 90, evses: 400 }, before)).toEqual([]);
    expect(losses({ ...before, sites: 89 }, before)).toEqual(["sites fell from 100 to 89"]);
  });

  it("refuses a baseline without a count", () => {
    const { sites: _sites, ...rest } = before;
    expect(() => losses(before, rest as typeof before)).toThrow("does not count its sites");
  });
});

describe("aggregator health", () => {
  const feed = (slug: string, state: string, row_count = 5) => ({
    slug,
    status: state,
    row_count,
    last_updated_at: "2026-12-28T20:06:53Z",
  });

  it("reports one that is not OK, or OK with rows the file does not hold", () => {
    const health = healthOf({
      feeds: [feed("gireve", "KO"), feed("qualicharge", "OK"), feed("ze-watt", "OK")],
    });
    expect(healthProblems(health, { qualicharge: {} })).toEqual([
      "the publisher reports aggregator gireve as KO, last read 2026-12-28T20:06:53Z",
      "aggregator ze-watt has no row in the file",
    ]);
    expect(healthProblems(healthOf({ feeds: [feed("empty", "OK", 0)] }), {})).toEqual([]);
  });

  it("refuses an answer that lists none, or one without its name or row count", () => {
    const { slug: _slug, ...unnamed } = feed("gireve", "OK");
    const { row_count: _rows, ...uncounted } = feed("gireve", "OK");
    for (const body of [{}, { feeds: [] }, "OK", { feeds: [unnamed] }, { feeds: [uncounted] }]) {
      expect(() => healthOf(body)).toThrow();
    }
  });
});

describe("a qualification", () => {
  const now = Date.now();
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const dynamic = [
    "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage,origin",
    `FRBFCEVDIUF1,en_service,libre,${ago(0)},qualicharge`,
    `FRBFCEVDIUF1,en_service,occupe,${ago(1)},gireve`,
    // Too old to contradict, and an unknown status nobody contradicts.
    `FRBFCEVDIUF2,en_service,libre,${ago(0)},qualicharge`,
    `FRBFCEVDIUF2,en_service,occupe,${ago(5)},gireve`,
    `ATHTBE1012062,inconnu,inconnu,${ago(0)},gireve`,
    // One aggregator that states two things at once is not two that differ.
    `ATHTBE1012063,en_service,libre,${ago(0)},gireve`,
    `ATHTBE1012063,en_service,occupe,${ago(0)},gireve`,
    `UNLISTED,en_service,libre,${ago(0)},gireve`,
    "",
  ].join("\n");
  const answers =
    (health: unknown, status = dynamic): FetchFn =>
    async (input) => {
      const url = String(input);
      if (url.includes("status=1")) return Response.json(health);
      if (url.includes("include_origin=1")) return new Response(status);
      if (url.includes("95b787a1")) return new Response(fixture("irve-tariffs.csv"));
      return new Response(fixture("irve-static.csv"));
    };
  const ok = (slug: string) => ({ slug, status: "OK", row_count: 1 });

  it("reads the publisher's files as the service does and reports counts alone", async () => {
    const report = await qualifyIrve(answers({ feeds: [ok("qualicharge"), ok("gireve")] }));
    expect(report.problems).toEqual([]);
    expect(report).toMatchObject({
      counts: { statuses: 4 },
      byStatus: { unknown: 3, available: 1 },
      contradicted: 1,
      rejected: 1,
      skipped: {},
      aggregators: {
        qualicharge: { rows: 2, unplaced: 0, newestAt: ago(0) },
        gireve: { rows: 6, unplaced: 1, newestAt: ago(0) },
      },
    });
    expect(JSON.stringify(report)).not.toContain("FRBFCEVDIUF1");
  });

  it("reads a header of quoted names as the parser does", async () => {
    const health = { feeds: [ok("qualicharge"), ok("gireve")] };
    const quoted = dynamic.replace(/^.*/, (header) => header.replace(/\w+/g, '"$&"'));
    const report = await qualifyIrve(answers(health, quoted));
    expect(report).toMatchObject({ problems: [], contradicted: 1, rejected: 1 });
  });

  it("fails on an aggregator that is down and on a loss since the baseline", async () => {
    const report = await qualifyIrve(answers({ feeds: [{ ...ok("gireve"), status: "KO" }] }), {
      counts: { sites: 100, evses: 1, statuses: 1, offers: 0 },
    });
    expect(report.problems).toEqual([
      "the publisher reports aggregator gireve as KO, last read at no stated time",
      expect.stringMatching(/^sites fell from 100 to \d$/),
    ]);
  });
});
