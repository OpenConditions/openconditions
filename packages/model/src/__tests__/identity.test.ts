import { describe, expect, it } from "vitest";
import {
  canonicalIdOf,
  formatRecordId,
  isInstanceId,
  isSourceId,
  jcs,
  normalizeNamespace,
  parseRecordId,
  recordLocalId,
  sourceRecordId,
} from "../kernel/identity.js";

describe("record ids", () => {
  it("round-trips and splits on the first three colons only", () => {
    const id = formatRecordId({ class: "situation", namespace: "de-ndw", localId: "NDW01:SRA:1" });
    expect(id).toBe("oc:situation:de-ndw:NDW01:SRA:1");
    expect(parseRecordId(id)).toEqual({
      class: "situation",
      namespace: "de-ndw",
      localId: "NDW01:SRA:1",
    });
  });

  it("writes a publisher id's line breaks percent-encoded and keeps the rest", () => {
    const local = recordLocalId("FI*TSL*\n\r\u2028\u2029 \u00e4:1");
    expect(local).toBe("FI*TSL*%0A%0D%E2%80%A8%E2%80%A9 \u00e4:1");
    expect(parseRecordId(`oc:feature:fi-x:${local}`)?.localId).toBe(local);
    expect(recordLocalId(local)).not.toBe(local);
    expect(recordLocalId("\n")).toBe("%0A");
    expect(recordLocalId("%0A")).toBe("%250A");
  });

  it("uses a stable bounded key for a long native id without aliasing literal digest text", () => {
    const native = "é".repeat(300);
    const id = sourceRecordId("feature", "demo", native);
    expect(id).toMatch(/^oc:feature:demo:%sha256-[a-f0-9]{64}$/);
    expect(sourceRecordId("feature", "demo", native)).toBe(id);
    expect(sourceRecordId("feature", "demo", `${native}x`)).not.toBe(id);
    expect(sourceRecordId("feature", "demo", parseRecordId(id)!.localId)).not.toBe(id);
  });

  it("accepts hostname instance ids as namespaces and rejects colons", () => {
    expect(parseRecordId("oc:observation:maps.example.org:x")?.namespace).toBe("maps.example.org");
    expect(() => formatRecordId({ class: "offer", namespace: "a:b", localId: "x" })).toThrow();
    expect(parseRecordId("oc:event:de-ndw:x")).toBeNull();
  });

  it("separates source ids from instance ids", () => {
    expect(isSourceId("de-by-mobilithek-events")).toBe(true);
    expect(isSourceId("maps.example.org")).toBe(false);
    expect(isInstanceId("maps.example.org")).toBe(true);
    expect(isInstanceId("Maps.example.org")).toBe(false);
    expect(isInstanceId("-local")).toBe(false);
  });

  it("takes a configured instance id only as a lower-case DNS name", () => {
    expect(isInstanceId("openmapx.com")).toBe(true);
    expect(isInstanceId("node-a")).toBe(true);
    expect(isInstanceId(`${"a".repeat(63)}.example.org`)).toBe(true);
    for (const bad of [
      "",
      "a..b",
      "a-.b",
      "a.-b",
      ".a",
      "a.",
      "a_b",
      "a:b",
      `${"a".repeat(64)}.org`,
    ]) {
      expect(isInstanceId(bad), bad).toBe(false);
    }
    const long = Array.from({ length: 64 }, () => "abc").join(".");
    expect(long.length).toBeGreaterThan(253);
    expect(isInstanceId(long)).toBe(false);
  });

  it("keeps canonicalId = sha256([namespace, localId]) with the namespace normalised", () => {
    expect(canonicalIdOf(" DE-NDW ", "x")).toBe(canonicalIdOf("de-ndw", "x"));
    expect(canonicalIdOf("a:b", "c")).not.toBe(canonicalIdOf("a", "b:c"));
    expect(() => normalizeNamespace("   ")).toThrow();
  });

  it("canonicalises JSON with RFC 8785", () => {
    expect(jcs({ b: 1, a: [2, "x"] })).toBe('{"a":[2,"x"],"b":1}');
    expect(() => jcs(undefined)).toThrow();
  });
});
