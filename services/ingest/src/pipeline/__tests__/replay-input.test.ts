import { expect, test } from "vitest";
import { repoFeed } from "../../__tests__/helpers/catalog.js";
import { sha256 } from "../../importers/decode.js";
import { plainPayloads } from "../facts.js";
import { replayInput, replayLayout } from "../replay-input.js";

const feed = repoFeed("usgs-quakes");
const at = new Date("2026-10-09T01:20:00Z");
const facts = {
  fetchedAt: at.toISOString(),
  endpointUrls: { recent: "https://example.test/never-store-this", window: "https://example.test" },
};
const order = ["window", "recent"];
const bodies = ["old", "new", "recent"].map((s) => Buffer.from(s));
const hashes = bodies.map(sha256);
const payloads = plainPayloads({ recent: bodies.slice(2), window: bodies.slice(0, 2) });

test("reconstructs the reader's role order and page boundaries from the fetch order", async () => {
  const saved = await replayLayout(feed, facts, order, payloads, hashes);
  expect(saved).toEqual({
    roles: [
      ["window", 2],
      ["recent", 1],
    ],
    fetchedAt: facts.fetchedAt,
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  const input = replayInput(feed, at, hashes, saved)?.(bodies);
  expect(Object.keys(input!.payloads)).toEqual(["recent", "window"]);
  expect(input?.payloads).toEqual(payloads);
  expect(replayInput(feed, at, [...hashes].reverse(), saved)).toBeUndefined();
  expect(
    replayInput(feed, at, hashes, {
      ...saved,
      roles: [
        ["window", 1],
        ["recent", 2],
      ],
    }),
  ).toBeUndefined();
  expect(
    replayInput({ ...feed, attribution: "another operator" }, at, hashes, saved),
  ).toBeUndefined();
  expect(replayInput(feed, new Date(0), hashes, saved)).toBeUndefined();
});

test("stores no replay layout for forbidden, held, transformed or missing inputs", async () => {
  expect(
    await replayLayout({ ...feed, rawRetention: "none" }, facts, order, payloads, hashes),
  ).toBeUndefined();
  expect(
    await replayLayout({ ...feed, keepsRawFiles: false }, facts, order, payloads, hashes),
  ).toBeUndefined();
  expect(await replayLayout(feed, facts, ["recent"], payloads, hashes.slice(2))).toBeUndefined();
  expect(
    await replayLayout(feed, facts, order, payloads, [hashes[0]!, hashes[2]!]),
  ).toBeUndefined();
  expect(
    await replayLayout(feed, facts, order, payloads, [hashes[1]!, ...hashes.slice(1)]),
  ).toBeUndefined();
});
