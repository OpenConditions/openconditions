import { describe, expect, it } from "vitest";
import { evidenceRowsToLedger, type ReportEvidenceRow } from "../evidence-ledger.js";

const NOW = "2026-07-11T12:00:00.000Z";

function row(overrides: Partial<ReportEvidenceRow> = {}): ReportEvidenceRow {
  return {
    id: 1,
    evidenceKind: "report",
    actorKeyId: "key-a",
    sourceId: null,
    occurredAt: "2026-07-11T11:00:00.000Z",
    details: {},
    ...overrides,
  };
}

describe("evidenceRowsToLedger — kind mapping", () => {
  it("sets ledger.now from the passed instant and passes entries through", () => {
    const ledger = evidenceRowsToLedger([row()], NOW);
    expect(ledger.now).toBe(NOW);
    expect(ledger.entries).toHaveLength(1);
  });

  it("maps report → report and carries id/at/reporterKey", () => {
    const [entry] = evidenceRowsToLedger(
      [row({ id: 7, evidenceKind: "report", actorKeyId: "key-x", occurredAt: NOW })],
      NOW,
    ).entries;
    expect(entry).toMatchObject({ id: "7", at: NOW, kind: "report", reporterKey: "key-x" });
  });

  it("maps confirm → confirm", () => {
    const [entry] = evidenceRowsToLedger([row({ evidenceKind: "confirm" })], NOW).entries;
    expect(entry!.kind).toBe("confirm");
  });

  it("maps negate → negate", () => {
    const [entry] = evidenceRowsToLedger([row({ evidenceKind: "negate" })], NOW).entries;
    expect(entry!.kind).toBe("negate");
  });

  it("maps official_match → external official rejected when details.outcome says so", () => {
    const [entry] = evidenceRowsToLedger(
      [row({ evidenceKind: "official_match", details: { outcome: "rejected" } })],
      NOW,
    ).entries;
    expect(entry!.external).toEqual({ source: "official", outcome: "rejected" });
  });

  it("maps official_match with explicit confirmed outcome", () => {
    const [entry] = evidenceRowsToLedger(
      [row({ evidenceKind: "official_match", details: { outcome: "confirmed" } })],
      NOW,
    ).entries;
    expect(entry!.external).toEqual({ source: "official", outcome: "confirmed" });
  });

  it("defaults official_match to confirmed only when the outcome is genuinely absent", () => {
    for (const details of [undefined, null, {}, { outcome: undefined }, { other: "x" }]) {
      const [entry] = evidenceRowsToLedger(
        [row({ evidenceKind: "official_match", details })],
        NOW,
      ).entries;
      expect(entry!.kind).toBe("external");
      expect(entry!.external).toEqual({ source: "official", outcome: "confirmed" });
    }
  });

  it("takes the official confirmations before a withdrawal away, and nothing else", () => {
    const at = (minute: number) => `2026-07-11T11:${minute}:00.000Z`;
    const official = (id: number, outcome: string) =>
      row({ id, evidenceKind: "official_match", occurredAt: at(10 + id), details: { outcome } });
    const rows = [
      row({ id: 1, occurredAt: at(10) }),
      row({ id: 2, evidenceKind: "confirm", actorKeyId: "key-b", occurredAt: at(11) }),
      official(3, "confirmed"),
      row({ id: 4, evidenceKind: "reviewer_accept", occurredAt: at(14) }),
      official(5, "withdrawn"),
    ];
    const ids = (now: string, more: ReportEvidenceRow[] = []) =>
      evidenceRowsToLedger([...rows, ...more], now).entries.map(({ id }) => id);
    expect(ids(NOW)).toEqual(["1", "2", "4"]);
    // As it was before, and after another official situation confirmed the report.
    expect(ids(at(14))).toEqual(["1", "2", "3", "4"]);
    expect(ids(NOW, [official(6, "confirmed")])).toEqual(["1", "2", "4", "6"]);
  });

  it("throws TypeError on a PRESENT but unrecognized official_match outcome (never coerce to confirmed)", () => {
    for (const outcome of ["REJECTED", "reject", "", 0, true]) {
      expect(() =>
        evidenceRowsToLedger(
          [row({ id: 99, evidenceKind: "official_match", details: { outcome } })],
          NOW,
        ),
      ).toThrow(TypeError);
    }
  });

  it("names the row id and the bad outcome value in the error", () => {
    expect(() =>
      evidenceRowsToLedger(
        [row({ id: 99, evidenceKind: "official_match", details: { outcome: "REJECTED" } })],
        NOW,
      ),
    ).toThrow(/99.*REJECTED/);
  });

  it("maps reviewer_accept → external reviewer confirmed", () => {
    const [entry] = evidenceRowsToLedger([row({ evidenceKind: "reviewer_accept" })], NOW).entries;
    expect(entry!.kind).toBe("external");
    expect(entry!.external).toEqual({ source: "reviewer", outcome: "confirmed" });
  });

  it("maps reviewer_reject → external reviewer rejected", () => {
    const [entry] = evidenceRowsToLedger([row({ evidenceKind: "reviewer_reject" })], NOW).entries;
    expect(entry!.external).toEqual({ source: "reviewer", outcome: "rejected" });
  });

  it("sets reporterKey to undefined when actorKeyId is null/undefined", () => {
    const [nullKey] = evidenceRowsToLedger([row({ actorKeyId: null })], NOW).entries;
    expect(nullKey!.reporterKey).toBeUndefined();
    const [missing] = evidenceRowsToLedger(
      [{ id: 1, evidenceKind: "report", occurredAt: NOW }],
      NOW,
    ).entries;
    expect(missing!.reporterKey).toBeUndefined();
  });

  it("dates a report when it was reported, never later than it arrived", () => {
    const [backdated] = evidenceRowsToLedger(
      [row({ details: { reportedAt: "2026-07-11T09:30:00.000Z" } })],
      NOW,
    ).entries;
    expect(backdated!.at).toBe("2026-07-11T09:30:00.000Z");
    const [ahead] = evidenceRowsToLedger(
      [row({ details: { reportedAt: "2026-07-11T11:03:00.000Z" } })],
      NOW,
    ).entries;
    expect(ahead!.at).toBe("2026-07-11T11:00:00.000Z");
  });

  it("throws TypeError on an unknown evidence_kind (corrupt ledger, fail loudly)", () => {
    expect(() => evidenceRowsToLedger([row({ evidenceKind: "bogus" })], NOW)).toThrow(TypeError);
  });
});
