import { contentHash } from "@openconditions/model";
import { expect, it } from "vitest";
import { useGranicaCapture } from "./helpers/granica.js";

const capture = useGranicaCapture("2026-11-09T18:26:35.741Z", { subscribe: true });
const { body, poll, get, registry } = capture;

it("preserves waits through 304 and schema drift and hides expired waits before cleanup", async () => {
  const { sourceRows, initial } = await capture.firstPoll();
  expect(
    sourceRows
      .map((r: { result: { value: { waitMinutes: number } } }) => r.result.value.waitMinutes)
      .sort((a: number, b: number) => a - b),
  ).toEqual([0, 0, 120, 180, 600, 780]);
  const geo = await get("/features.geojson?kind=border_crossing&expand=components");
  expect(geo.features).toHaveLength(3);
  expect(JSON.stringify(geo)).toContain("CC0-1.0");
  const journal =
    await capture.sql`SELECT record_class, snapshot FROM conditions.federation_outbox WHERE operation = 'create' ORDER BY seq`;
  expect(journal.filter((r) => r.record_class === "feature")).toHaveLength(3);
  const journalWaits = journal
    .filter((r) => r.record_class === "observation")
    .map((r) => r.snapshot);
  expect(journalWaits).toHaveLength(6);
  for (const row of journal) {
    expect(registry.validate(row.snapshot).ok).toBe(true);
    expect(row.snapshot.contentHash).toBe(contentHash(row.snapshot));
  }
  for (const feature of initial.records) {
    const matches = journal.filter(
      (r) => r.record_class === "feature" && r.snapshot.id === feature.id,
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]!.snapshot.location).toEqual(feature.location);
    expect(feature.components.map((c: { key: string }) => c.key)).toEqual([
      "pl-ua-car",
      "pl-ua-dmc-gt7500",
    ]);
  }
  expect(journalWaits.map((r) => r.result.value.waitMinutes).sort((a, b) => a - b)).toEqual([
    0, 0, 120, 180, 600, 780,
  ]);
  expect(journalWaits.every((r) => r.freshness.expiresAt.startsWith("2026-11-09T20:"))).toBe(true);
  const held = await capture.refresh("2026-11-09T18:57:00Z");
  capture.setTime("2026-11-09T19:28:00Z");
  expect((await poll(null, 304)).error).toBeUndefined();
  expect(await capture.readings()).toEqual(held);
  capture.setTime("2026-11-09T19:59:00Z");

  for (const drift of [
    body.replace("Godzina aktualizacji:", "Missing:"),
    body.replaceAll("[h]", "[min]"),
    body.replace("obrazek  AUTOKARY", "obrazek VANS"),
    body.replaceAll(">7,5T DMC", "≤7,5T DMC"),
    body.replaceAll("19:00", "23:00"),
  ]) {
    // A fresh role state isolates each adverse acquisition from scheduler backoff.
    capture.restart();
    expect((await poll(drift)).error).toBeDefined();
  }
  capture.restart();
  expect(await capture.readings()).toEqual(held);
  await capture.checkExpiry("2026-11-09T20:30:00Z", "2026-11-09T21:01:00Z");
});
