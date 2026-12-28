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
const status = (featureId: string, componentKey: string, value = "available") => ({
  featureId,
  componentKey,
  property: componentKey.includes("/") ? "charging.connector_status" : "charging.evse_status",
  value,
});
const kinds = (found: string[]) => found.map((line) => line.split(":")[0]);

describe("what a consumer of charging sites relies on", () => {
  const sound = site("a", [evse("E1"), plug("E1", ["t"])]);
  const offers = [{ id: "t", featureId: "a" }];

  it("holds for sound records", () => {
    expect(breaches([sound], [status("a", "E1"), status("a", "E1/2")], offers)).toEqual([]);
  });

  it("names each kind of breach once, with its count and an example", () => {
    expect(breaches([sound, sound], [], offers)).toContain("two sites of one id: 1, e.g. a");
    expect(kinds(breaches([sound, site("b", [evse("E1")])], [], offers))).toEqual([
      "an EVSE id on two charge points",
    ]);
    for (const at of [undefined, [200, 48], [47.99, 47.99]]) {
      expect(kinds(breaches([site("b", [evse("E2")], at ?? null)], [], []))).toEqual([
        "a site without a usable position",
      ]);
    }
    expect(kinds(breaches([site("b", [])], [], []))).toEqual(["a site without a charge point"]);
    expect(kinds(breaches([site("b", [evse("E2"), plug("E3")])], [], []))).toEqual([
      "a connector without its charge point",
    ]);
    expect(kinds(breaches([sound], [], [{ id: "t", featureId: "b" }]))).toEqual([
      "a connector naming a tariff its site does not offer",
    ]);
    expect(breaches([sound], [status("a", "E9"), status("z", "E1")], offers)).toEqual([
      "a status without its component: 2, e.g. a E9",
    ]);
    expect(kinds(breaches([sound], [status("a", "E1", "libre")], offers))).toEqual([
      "a status OpenMapX does not know",
    ]);
    expect(kinds(breaches([sound], [status("a", "E1"), status("a", "E1")], offers))).toEqual([
      "two statuses of one component",
    ]);
  });
});

describe("counts against a baseline", () => {
  const before = { sites: 100, evses: 200, statuses: 50, offers: 10, byStatus: {} };

  it("reports a loss of more than a tenth only", () => {
    expect(losses({ ...before, sites: 90, evses: 400 }, before)).toEqual([]);
    expect(losses({ ...before, sites: 89 }, before)).toEqual(["sites fell from 100 to 89"]);
  });
});

describe("aggregator health", () => {
  const feed = (slug: string, status: string, row_count = 5) => ({
    slug,
    status,
    row_count,
    last_updated_at: "2026-12-28T20:06:53Z",
  });
  const report = { records: 5, unplaced: 0, contradicted: 0 };

  it("reports one that is down, or healthy with rows the file does not hold", () => {
    const health = healthOf({
      feeds: [feed("gireve", "KO"), feed("qualicharge", "OK"), feed("ze-watt", "OK")],
    });
    expect(healthProblems(health, { qualicharge: report })).toEqual([
      "aggregator gireve is down since 2026-12-28T20:06:53Z",
      "aggregator ze-watt has no row in the file",
    ]);
    expect(healthProblems(healthOf({ feeds: [feed("empty", "OK", 0)] }), {})).toEqual([]);
  });

  it("refuses an answer that lists none", () => {
    for (const body of [{}, { feeds: [] }, "OK"]) expect(() => healthOf(body)).toThrow("no feeds");
  });
});

describe("a qualification", () => {
  const now = new Date().toISOString();
  const dynamic = [
    "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage,origin",
    `FRBFCEVDIUF1,en_service,libre,${now},qualicharge`,
    `FRBFCEVDIUF1,en_service,occupe,${now},gireve`,
    `ATHTBE1012063,en_service,libre,${now},gireve`,
    "",
  ].join("\n");
  const answers =
    (health: unknown): FetchFn =>
    async (input) => {
      const url = String(input);
      if (url.includes("status=1")) return Response.json(health);
      if (url.includes("include_origin=1")) return new Response(dynamic);
      if (url.includes("95b787a1")) return new Response(fixture("irve-tariffs.csv"));
      return new Response(fixture("irve-static.csv"));
    };
  const ok = (slug: string) => ({ slug, status: "OK", row_count: 1 });

  it("reads the publisher's files as the service does and reports counts alone", async () => {
    const report = await qualifyIrve({
      fetch: answers({ feeds: [ok("qualicharge"), ok("gireve")] }),
    });
    expect(report.problems).toEqual([]);
    expect(report.counts).toMatchObject({ statuses: 2, byStatus: { unknown: 1, available: 1 } });
    expect(report.aggregators).toMatchObject({
      qualicharge: { records: 1, contradicted: 1 },
      gireve: { records: 2, contradicted: 1 },
    });
    expect(JSON.stringify(report)).not.toContain("FRBFCEVDIUF1");
  });

  it("fails on an aggregator that is down and on a loss since the baseline", async () => {
    const report = await qualifyIrve({
      fetch: answers({ feeds: [{ ...ok("gireve"), status: "KO" }] }),
      baseline: { counts: { sites: 100, evses: 1, statuses: 1, offers: 0, byStatus: {} } },
    });
    expect(report.problems).toEqual([
      "aggregator gireve is down since an unknown time",
      expect.stringMatching(/^sites fell from 100 to \d$/),
    ]);
  });
});
