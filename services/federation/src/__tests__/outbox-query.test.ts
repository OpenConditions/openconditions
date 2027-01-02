import { RECORD_FILTER_KEYS } from "@openconditions/federation";
import { describe, expect, it } from "vitest";
import { OutboxQueryError, parseOutboxQuery } from "../outbox-query.js";

describe("parseOutboxQuery", () => {
  it("refuses a parameter it does not know, naming it", () => {
    expect(() => parseOutboxQuery({ kind: "closure" })).toThrow(OutboxQueryError);
    expect(() => parseOutboxQuery({ after: "1.1", publicOnly: "false" })).toThrow(
      /^publicOnly is not a parameter/,
    );
  });

  it("accepts every filter key, the cursor and the page size", () => {
    const parsed = parseOutboxQuery({
      after: "12.3",
      limit: "50",
      bbox: "4,50,6,54",
      classes: "situation,feature",
      kinds: "closure",
      domains: "roads",
      privacyClasses: "authoritative",
      minEvidenceTier: "self_reported",
      maxAgeSec: "3600",
    });
    expect(Object.keys(parsed.filter ?? {}).sort()).toEqual([...RECORD_FILTER_KEYS].sort());
    expect(parsed.after).toEqual({ txid: "12", seq: 3 });
    expect(parsed.limit).toBe(50);
  });

  it("refuses readings, which have no entries", () => {
    expect(() => parseOutboxQuery({ classes: "situation,observation" })).toThrow(/classes/);
  });

  it("builds a next link from known parameters only", () => {
    const parsed = parseOutboxQuery({ kinds: "closure", limit: "5" });
    const next = Object.fromEntries(new URLSearchParams(parsed.nextParams));
    expect(() => parseOutboxQuery({ ...next, after: "1.1" })).not.toThrow();
  });
});
