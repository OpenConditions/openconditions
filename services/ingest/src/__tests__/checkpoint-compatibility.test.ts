import { expect, it } from "vitest";
import { unreadableStates } from "../instance/preview.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { memoryRelease, servedBy } from "./helpers/releases.js";

const target = {
  catalog: REPO_CATALOG,
  release: {
    ...memoryRelease(2, {
      readers: [
        {
          family: "hazards/geonet",
          slots: servedBy("hazards/geonet"),
          code: Buffer.from("replacement"),
        },
        { family: "hazards/jma", slots: servedBy("hazards/jma-xml"), code: Buffer.from("JMA") },
        { family: "hazards/events", slots: servedBy("hazards/usgs"), code: Buffer.from("USGS") },
      ],
    }),
    voucher: { origin: "image" as const },
  },
};

it.each([
  ["jp-jma-quakes", "hazards/jma-xml", "hazards/geonet"],
  ["jp-jma-alerts", "hazards/jma-xml", "hazards/geonet"],
  ["nz-geonet-quakes", "hazards/geonet", "hazards/jma-xml"],
] as const)("accepts version 1 only within the state type of %s", (sourceId, slot, other) => {
  const concerned = [repoFeed(sourceId)];
  const kept = { sourceId, version: 1, slot, asOf: new Date(0) };
  expect(unreadableStates([kept], { target, concerned })).toEqual([]);
  expect(unreadableStates([{ ...kept, slot: other }], { target, concerned })).toMatchObject([
    {
      code: "state_unreadable",
      feed: sourceId,
      message: expect.stringContaining(other),
      remedy: expect.stringContaining("new feed id"),
    },
  ]);
});

it("leaves an old checkpoint alone during a stateless interval", () => {
  const feed = repoFeed("usgs-quakes");
  const kept = { sourceId: feed.id, version: 1, slot: "hazards/geonet", asOf: new Date(0) };
  expect(unreadableStates([kept], { target, concerned: [feed] })).toEqual([]);
});
