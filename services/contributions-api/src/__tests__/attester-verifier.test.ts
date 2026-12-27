import { describe, expect, it } from "vitest";
import { UNVERIFIED_ATTESTATION, UNVERIFIED_OSM_AUTH } from "../attester/verifier.js";

const KINDS = ["android-keystore", "app-attest", "play-integrity"] as const;

describe("UNVERIFIED_ATTESTATION default verifier", () => {
  it("returns verified:false for every attestation kind (forgery hole closed)", async () => {
    for (const kind of KINDS) {
      const result = await UNVERIFIED_ATTESTATION.verify(
        { kind, blob: "anything-a-sybil-sends" },
        { keyId: "key-1" },
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toBe("no-platform-verifier-configured");
    }
  });
});

describe("UNVERIFIED_OSM_AUTH default verifier", () => {
  it("returns verified:false for any osmAuth token (presence buys no trust)", async () => {
    const result = await UNVERIFIED_OSM_AUTH.verify("anything-a-sybil-sends", { keyId: "key-1" });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("no-osm-verifier-configured");
    expect(Object.keys(result).sort()).toEqual(["reason", "verified"]);
  });
});
