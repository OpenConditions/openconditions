import type { ReleaseManifest } from "@openconditions/importer-contract";
import { expect, it } from "vitest";
import { verifyTrust } from "../releases/trust.js";
import { memoryRelease, servedBy, TestPublisher } from "./helpers/releases.js";

const reader = (family: string) => ({ family, code: Buffer.from(family), slots: servedBy(family) });
const kept = reader("charging/irve");
const old = reader("hazards/geonet");
const feed = {
  kind: "feed",
  id: "nz-geonet-quakes",
  reason: "The publisher closed its service",
} as const;
const slot = { kind: "slot", id: old.family, reason: "No source uses this format" } as const;
const next = (retirements: ReleaseManifest["retirements"]) =>
  memoryRelease(2, { readers: [kept], over: { feedIds: ["fr-irve-charging"], retirements } });

it("requires every removed feed and slot by kind, even when the last release was withdrawn", async () => {
  const publisher = new TestPublisher();
  const origin = memoryRelease(1, {
    readers: [kept, old],
    over: { feedIds: [feed.id, "fr-irve-charging"] },
  });
  const first = await publisher.publish(origin);
  const withdrawn = await publisher.publish(undefined, {
    previous: first,
    withdraw: [{ digest: origin.digest, reason: "broken", at: "2026-10-12T00:00:00Z" }],
  });
  expect(withdrawn.targets.has("releases/1.json")).toBe(false);
  for (const previous of [first, withdrawn]) {
    await expect(publisher.publish(next([slot]), { previous })).rejects.toThrow(feed.id);
    await expect(publisher.publish(next([feed]), { previous })).rejects.toThrow(slot.id);
    for (const item of [
      { ...feed, id: "absent" },
      { ...feed, kind: "slot" as const },
      { ...feed, id: "fr-irve-charging" },
      feed,
    ]) {
      await expect(async () =>
        publisher.publish(next([feed, slot, item]), { previous }),
      ).rejects.toThrow();
    }
    await expect(
      publisher.publish(next([{ ...feed, replacement: "missing" }, slot]), { previous }),
    ).rejects.toThrow(/replacement/);
    const accepted = await publisher.publish(
      next([{ ...feed, replacement: "fr-irve-charging" }, slot]),
      { previous },
    );
    expect((await verifyTrust(publisher.trustRoot, [], accepted)).releases.has(2)).toBe(true);
  }
  await expect(publisher.publish(next([feed, slot]))).rejects.toThrow(/retirement/);
});
