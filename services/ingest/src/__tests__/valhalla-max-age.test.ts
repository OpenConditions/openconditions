import { describe, expect, it } from "vitest";
import { valhallaMaxAge } from "../publish-routes.js";

const now = new Date("2026-09-11T00:00:00Z");
const later = {
  fresh_until: "2026-09-11T00:02:00Z",
  expires_at: "2026-09-11T00:03:00Z",
  valid_to: "2026-09-11T00:04:00Z",
  next_transition_at: "2026-09-11T00:04:00Z",
};
const invalid = { fresh_until: "bad", expires_at: null, valid_to: "", next_transition_at: null };

describe("Valhalla exclusions cache lifetime", () => {
  it("finds the earliest of 180,000 deadlines without exceeding the argument limit", () => {
    const conditions = Array.from({ length: 45_000 }, () => ({ routing_evidence: later }));
    conditions[conditions.length - 2] = {
      routing_evidence: { ...later, expires_at: "2026-09-11T00:00:21.999Z" },
    };
    expect(valhallaMaxAge(conditions, now)).toBe(21);
  });

  it.each(["fresh_until", "expires_at", "valid_to", "next_transition_at"])(
    "uses %s even when other deadlines are missing or malformed",
    (field) => {
      const evidence = { ...invalid, [field]: "2026-09-11T00:00:05.500Z" };
      expect(valhallaMaxAge([{ routing_evidence: evidence }], now)).toBe(5);
    },
  );

  it("disables caching without a usable deadline", () => {
    expect(valhallaMaxAge([], now)).toBe(0);
    expect(valhallaMaxAge([{ routing_evidence: invalid }], now)).toBe(0);
  });

  it("clamps the cache lifetime to 0–90 seconds", () => {
    const expired = { ...later, valid_to: "2026-09-10T23:59:59Z" };
    expect(valhallaMaxAge([{ routing_evidence: expired }], now)).toBe(0);
    expect(valhallaMaxAge([{ routing_evidence: later }], now)).toBe(90);
  });
});
