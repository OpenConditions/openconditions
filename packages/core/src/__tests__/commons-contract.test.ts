import { describe, expect, it } from "vitest";
import {
  type BetaPosterior,
  centroid,
  confidenceEnum,
  type EvidenceLedger,
  type EvidencePolicy,
  evaluateEvidence,
  gridCell,
  isoUtcEpochMs,
  reliabilityLowerBound,
  shrinkToward,
  updateReliability,
} from "../index.js";

// Import through the package barrel so these calls catch missing exports and signature changes.

const GRID_CELL_FORMAT = /^-?\d+:-?\d+$/;

describe("commons substrate public contract (packages/core barrel)", () => {
  it("canonical.ts geometry/time helpers are reachable", () => {
    expect(centroid({ type: "Point", coordinates: [6.5, 52.0] })).toEqual([6.5, 52.0]);
    expect(gridCell([6.5, 52.0], 100)).toMatch(GRID_CELL_FORMAT);
    expect(Number.isInteger(isoUtcEpochMs("2026-07-10T12:00:00Z"))).toBe(true);
  });

  it("evidence.ts evaluateEvidence + confidenceEnum are reachable", () => {
    const ledger: EvidenceLedger = {
      entries: [{ id: "e1", at: "2026-07-01T10:00:00.000Z", kind: "report", reporterKey: "k1" }],
      now: "2026-07-01T10:01:00.000Z",
    };
    const policy: EvidencePolicy = {
      policyVersion: "v1",
      corroborationMinDistinctKeys: 2,
      peerNegationMinKeys: 2,
      ttlSec: 900,
      maxLifetimeSec: 7200,
      scoreByState: {
        self_reported: 0.3,
        corroborated: 0.6,
        externally_resolved: 0.9,
        negated: 0,
        expired: 0,
      },
      reliabilityWeight: 0.1,
      peerConfidenceCap: 0.75,
      confirmDecay: 0.5,
      negateAsymmetry: 2,
      negateShrinkFactor: 0.5,
    };
    const result = evaluateEvidence(ledger, policy);
    expect(result.state).toBe("self_reported");
    expect(["observed", "likely", "possible", "unknown"]).toContain(
      confidenceEnum(result.confidenceScore),
    );
  });

  it("evidence.ts reliability posterior functions are reachable", () => {
    const prior: BetaPosterior = { alpha: 1, beta: 1 };
    const updated = updateReliability(prior, "confirmed");
    expect(updated).toEqual({ alpha: 2, beta: 1 });
    expect(reliabilityLowerBound(updated, 0.8)).toBeGreaterThan(0);
    expect(shrinkToward(updated, prior, 0.5)).toEqual({ alpha: 1.5, beta: 1 });
  });
});
