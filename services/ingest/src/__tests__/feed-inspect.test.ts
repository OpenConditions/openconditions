import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inspectFeed } from "../ops/feed-inspect.js";
import { repoFeed } from "./helpers/catalog.js";

const at = "2026-06-28T10:00:00Z";
const payload = readFileSync(
  new URL("../../../../packages/roads/src/__tests__/fixtures/lta/incidents.json", import.meta.url),
);
const feed = repoFeed("sg-lta-events");

describe("offline feed inspection", () => {
  it("links captured bytes to validated canonical previews and actual exports deterministically", async () => {
    const report = await inspectFeed(feed, [payload], at);
    expect(report).toEqual(await inspectFeed(feed, [payload], at));
    expect(report.inputs).toEqual([
      { sha256: expect.stringMatching(/^[a-f0-9]{64}$/), bytes: payload.length },
    ]);
    expect(report.counts).toMatchObject({ parsed: 3, selected: 3, valid: 3 });
    expect(report.records[0]).toMatchObject({
      validation: { ok: true },
      canonicalPreview: { revision: 1, provenance: { instanceId: "inspect.local" } },
    });
    expect(report.exports.geojson.features).toHaveLength(3);
    expect(report.exports.traff).toContain("<message ");
    expect(report.exports.cifs).toContain("<incidents");
    expect(report.exports.datex).toContain("sit:situation");
    expect(report.records[0]!.projection.traff.messages).toBeGreaterThan(0);
    expect(report.records[0]!.projection.cifs).toBeDefined();
  });

  it("keeps local drafts visible while explaining public source and licence withholding", async () => {
    for (const over of [{ restricted: true }, { license: "NOASSERTION" }]) {
      const report = await inspectFeed({ ...feed, ...over }, [payload], at);
      expect(report.records).toHaveLength(3);
      expect(report.records[0]!.canonicalPreview).toBeDefined();
      expect(report.records[0]!.projection.public.reason).toBe(
        over.restricted ? "restricted_source" : "non_public_license",
      );
      expect(report.exports.geojson.features).toHaveLength(0);
      expect(report.exports.traff).not.toContain("<message ");
      expect(report.exports.cifs).not.toContain("<incident ");
    }
  });

  it("reports model validation failures without passing bad geometry to exporters", async () => {
    const invalid = JSON.parse(payload.toString());
    invalid.value[0].Latitude = 1000;
    const report = await inspectFeed(feed, [Buffer.from(JSON.stringify(invalid))], at);
    expect(report.counts).toMatchObject({ parsed: 3, valid: 2 });
    const rejected = report.records.find((r) => !r.validation.ok)!;
    expect(rejected.validation).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ path: expect.any(Array), message: expect.any(String) }),
      ]),
    });
    expect(rejected.canonicalPreview).toBeNull();
    expect(rejected.projection.public.reason).toBe("invalid_draft");
    expect(report.exports.geojson.features).toHaveLength(2);
  });

  it("reports Finnish weight restriction diagnostics for each withholding publisher and retains the canonical location", async () => {
    const bytes = readFileSync(
      new URL(
        "../../../../packages/roads/src/__tests__/fixtures/digitraffic/weight-restriction.json",
        import.meta.url,
      ),
    );
    const report = await inspectFeed(repoFeed("fi-digitraffic-events"), [bytes], at);
    expect(report.counts).toMatchObject({ parsed: 1, valid: 1, publicEligible: 1 });
    expect(report.records[0]!.projection).toMatchObject({
      traff: { messages: 0, reason: "vehicle_specific_effect" },
      cifs: { incidents: 0, reason: "vehicle_specific_effect" },
      datex: { records: 0, reason: "vehicle_specific_effect" },
    });
    expect(report.exports.geojson.features[0]!.geometry).not.toBeNull();
    expect(report.records[0]!.effectStates).not.toBeNull();
    for (const format of ["traff", "cifs", "datex"] as const) {
      expect(report.records[0]!.projection[format].diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "vehicle_specific_effect",
            scope: "situation",
            disposition: "withheld",
            path: expect.stringMatching(/^\/effects\/\d+\//),
            effectId: expect.any(String),
          }),
        ]),
      );
    }
  });

  it("keeps DATEX snapshot accounting and the source record identity alongside exports", async () => {
    const bytes = readFileSync(
      new URL(
        "../../../../packages/roads/src/__tests__/fixtures/cita-lu/situations.xml",
        import.meta.url,
      ),
    );
    const report = await inspectFeed(repoFeed("lu-cita-events"), [bytes], at);
    expect(report.snapshot.complete).toBe(true);
    expect(report.snapshot.inputRecords).toBeGreaterThan(0);
    expect(report.accounting?.inputCount).toBe(report.snapshot.inputRecords);
    expect(report.counts.valid).toBeGreaterThan(0);
    expect(report.records[0]!.canonicalPreview?.["provenance"]).toHaveProperty("recordId");
  });

  it("refuses a large report with an actionable exact-ID example", async () => {
    const sample = JSON.parse(payload.toString());
    sample.value = Array.from({ length: 101 }, (_, i) => ({
      ...sample.value[0],
      Message: `Example ${i}`,
      Latitude: 1.0 + i * 0.01,
    }));
    await expect(inspectFeed(feed, [Buffer.from(JSON.stringify(sample))], at)).rejects.toThrow(
      /select --id.*oc:situation:/,
    );
    await expect(inspectFeed(feed, [], at)).rejects.toThrow("payload");
  });

  it("selects a record by exact ID without pretending the subset is the full parse", async () => {
    const all = await inspectFeed(feed, [payload], at);
    const id = String(all.records[1]!.draft["id"]);
    const selected = await inspectFeed(feed, [payload], at, { id });
    expect(selected.counts).toMatchObject({ parsed: 3, selected: 1 });
    expect(selected.records.map((r) => r.draft["id"])).toEqual([id]);
    await expect(inspectFeed(feed, [payload], at, { id: "missing" })).rejects.toThrow("not found");
  });

  it("rejects non-situation formats, ambiguous time and oversized inputs", async () => {
    await expect(inspectFeed(repoFeed("sg-lta-flow"), [payload], at)).rejects.toThrow("situation");
    await expect(inspectFeed(feed, [payload], "2026-06-28")).rejects.toThrow("offset");
    await expect(inspectFeed(feed, [Buffer.alloc(32 * 1024 * 1024 + 1)], at)).rejects.toThrow(
      "32 MiB",
    );
    await expect(inspectFeed(feed, [Buffer.from("broken JSON")], at)).rejects.toThrow("JSON");
    // Every record skipped gives as little as a list of none.
    const unplaced = Buffer.from('{"value":[{"Type":"Accident"}]}');
    expect((await inspectFeed(feed, [unplaced], at)).warnings).toContain(
      "empty_parse_is_not_proof_of_empty_source",
    );
    await expect(
      inspectFeed(repoFeed("lu-cita-events"), [Buffer.from("broken XML")], at),
    ).rejects.toThrow();
  });
});

it("exposes publisher loss paths alongside actual outputs, including successful partial projections", async () => {
  const bytes = readFileSync(
    new URL(
      "../../../../packages/roads/src/__tests__/fixtures/dir-fr/situations.xml",
      import.meta.url,
    ),
  );
  const report = await inspectFeed(repoFeed("fr-dir-events"), [bytes], at);
  expect(report.schemaVersion).toBe(2);
  const emitted = report.records.filter((r) => r.projection.datex.records > 0);
  expect(emitted.flatMap((r) => r.projection.datex.diagnostics)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "field_not_exported",
        disposition: "omitted",
        path: expect.stringContaining("/tmc"),
      }),
    ]),
  );
});

it("does not run XML diagnostics on records blocked before projection", async () => {
  const report = await inspectFeed({ ...feed, restricted: true }, [payload], at);
  for (const record of report.records) {
    expect(record.projection.traff).toMatchObject({ reason: "restricted_source", diagnostics: [] });
    expect(record.projection.cifs).toMatchObject({ reason: "restricted_source", diagnostics: [] });
    expect(record.projection.datex).toMatchObject({ reason: "restricted_source", diagnostics: [] });
  }
});

it("preserves VILD precision without overriding TraFF direction and timing gates", async () => {
  const bytes = readFileSync(
    new URL(
      "../../../../packages/roads/src/__tests__/fixtures/vild/ndw-method2-points.xml",
      import.meta.url,
    ),
  );
  const report = await inspectFeed(repoFeed("nl-ndw-events"), [bytes], at);
  expect(report.counts.valid).toBeGreaterThan(0);
  for (const record of report.records) {
    expect(record.canonicalPreview).toMatchObject({
      location: { fuzziness: "low_res", geometryOrigin: "tmc_table" },
    });
    expect(record.projection.traff.messages).toBe(0);
    expect(["unrepresentable_direction", "unsupported_timing"]).toContain(
      record.projection.traff.reason,
    );
    expect(record.projection.traff.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: "coarse_location" }),
    );
    // DATEX states the place by the Alert-C point the location table was read with.
    expect(record.projection.datex.records).toBeGreaterThan(0);
    expect(record.projection.datex.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: "coarse_location" }),
    );
  }
  expect(report.exports.geojson.features.length).toBeGreaterThan(0);
});
