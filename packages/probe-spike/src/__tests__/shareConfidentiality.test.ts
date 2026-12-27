import { describe, expect, it } from "vitest";
import {
  aggregateBatch,
  cellCount,
  encodeCoarsePartition,
  encodePrivateSegment,
  freshVerifyKey,
  histogramForRegion,
  measurementCell,
  PUBLIC_METADATA_DISCLOSURE,
  prepareReport,
  type RegionSpec,
  shardStructured,
} from "../index.js";

const REGION: RegionSpec = {
  regionId: "region-nl-utrecht-coarse",
  window: "2026-07-14T08:00Z/1h",
  segmentCount: 16,
  speedBucketCount: 8,
};

describe("invariant 4: share confidentiality", () => {
  it("neither the Leader nor the Helper input or output share alone equals the measurement", async () => {
    const vdaf = histogramForRegion(REGION);
    const cell = measurementCell(REGION, { segmentIndex: 7, clampedSpeed: 130 });
    const verifyKey = freshVerifyKey(vdaf);
    const report = await shardStructured(vdaf, cell);

    const plaintextOneHot = Array.from({ length: cellCount(REGION) }, (_, i) =>
      i === cell ? 1n : 0n,
    );

    // The two structured INPUT shares (what actually travels over the wire, one
    // per aggregator) each carry a masked measurement vector: neither equals the
    // plaintext one-hot, and each spreads mass across cells rather than spiking
    // at the true cell.
    const [leaderInput, helperInput] = report.inputShares;
    expect(leaderInput!.measurementShare).not.toEqual(plaintextOneHot);
    expect(helperInput!.measurementShare).not.toEqual(plaintextOneHot);
    expect(leaderInput!.measurementShare.filter((v) => v !== 0n).length).toBeGreaterThan(1);
    expect(helperInput!.measurementShare.filter((v) => v !== 0n).length).toBeGreaterThan(1);

    const prepared = await prepareReport(vdaf, verifyKey, report);

    expect(prepared.outputShares).toHaveLength(2);
    const [leader, helper] = prepared.outputShares;

    // Each additive output share is masked: it is NOT the plaintext one-hot,
    // and the two shares are not equal to each other.
    expect(leader).not.toEqual(plaintextOneHot);
    expect(helper).not.toEqual(plaintextOneHot);
    expect(leader).not.toEqual(helper);

    // A single share carries mass spread across many cells, not a clean spike at
    // the true cell — it does not decode to the segment.
    const leaderNonZero = leader!.filter((v) => v !== 0n).length;
    expect(leaderNonZero).toBeGreaterThan(1);

    // Only the COMBINED aggregation over the batch yields the true one-hot.
    const aggregate = aggregateBatch(vdaf, [prepared]);
    expect(aggregate[cell]).toBe(1);
    expect(aggregate.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("pins the complete public and private disclosure inventory", () => {
    expect(PUBLIC_METADATA_DISCLOSURE).toEqual({
      aggregatorSees: [
        "task id (the DAP task identifier)",
        "VDAF type and parameters (Prio3Histogram length + chunk length, or Prio3Sum bit width)",
        "coarse region id (approach A) or the public segment/region partition (approach B)",
        "batch window (the coarse time window / epoch)",
        "report id / 16-byte VDAF nonce",
        "public share (VDAF joint-randomness parts)",
        "this aggregator's own input share (an additive share that reveals nothing alone)",
      ],
      neverVisibleToOneAggregator: [
        "the private segment index (approach A)",
        "the clamped speed value",
        "the reporter identity or admission key id",
        "any coordinate, map-match, or raw trajectory",
        "the other aggregator's input share",
      ],
    });
  });

  it("keeps raw fields out of both encoded envelopes", async () => {
    // These are client-side envelopes with both shares, before transport to recipients.
    for (const report of [
      await encodePrivateSegment(REGION, { segmentIndex: 3, clampedSpeed: 90 }),
      await encodeCoarsePartition(90),
    ]) {
      expect(Object.keys(report).sort()).toEqual(["inputShares", "nonce", "publicShare"]);
      expect(report.inputShares).toHaveLength(2);
    }
  });
});
