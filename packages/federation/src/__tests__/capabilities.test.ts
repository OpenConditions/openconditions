import { describe, expect, it } from "vitest";
import {
  CapabilityNegotiationError,
  type NegotiableCapabilities,
  negotiateCapabilities,
} from "../capabilities.js";

function caps(overrides: Partial<NegotiableCapabilities> = {}): NegotiableCapabilities {
  return {
    protocolVersion: "1.0",
    schemaVersions: ["kernel@1.0", "situation/incident@1.0"],
    wireFormats: ["application/json"],
    deliveryModes: ["pull", "webhook"],
    convergenceBound: 300,
    ...overrides,
  };
}

describe("negotiateCapabilities", () => {
  it("agrees the MAX mutually-supported protocol version", () => {
    const local = caps({ protocolVersion: "1.0", protocolVersions: ["1.0", "1.1", "2.0"] });
    const peer = caps({ protocolVersion: "1.1", protocolVersions: ["1.1", "1.2", "2.0"] });
    const negotiated = negotiateCapabilities(local, peer);
    expect(negotiated.protocolVersion).toBe("2.0");
  });

  it("agrees a single common protocol version when both advertise one string", () => {
    const negotiated = negotiateCapabilities(
      caps({ protocolVersion: "0.1", protocolVersions: undefined }),
      caps({ protocolVersion: "0.1", protocolVersions: undefined }),
    );
    expect(negotiated.protocolVersion).toBe("0.1");
  });

  it("shares the schemas both run at one major, and intersects wireFormats and deliveryModes", () => {
    const local = caps({
      schemaVersions: [
        "kernel@1.0",
        "situation/incident@1.2",
        "observation/fuel.price@1.0",
        "situation/closure@1.0",
      ],
      wireFormats: ["application/json", "application/cbor"],
      deliveryModes: ["pull", "webhook", "sse", "pull"],
    });
    const peer = caps({
      schemaVersions: [
        "kernel@1.2",
        "situation/incident@1.0",
        "observation/fuel.price@2.0",
        "situation/alert@1.0",
      ],
      wireFormats: ["application/cbor"],
      deliveryModes: ["sse", "pull"],
    });
    const negotiated = negotiateCapabilities(local, peer);
    expect(negotiated.schemaVersions).toEqual(["kernel@1", "situation/incident@1"]);
    expect(negotiated.wireFormats).toEqual(["application/cbor"]);
    expect(negotiated.deliveryModes).toEqual(["pull", "sse"]);
  });

  it("takes the MAX (looser) convergenceBound both can meet", () => {
    const negotiated = negotiateCapabilities(
      caps({ convergenceBound: 120 }),
      caps({ convergenceBound: 600 }),
    );
    expect(negotiated.convergenceBound).toBe(600);
  });

  it("throws when there is NO common protocol version (peers cannot federate)", () => {
    const local = caps({ protocolVersion: "1.0", protocolVersions: ["1.0"] });
    const peer = caps({ protocolVersion: "2.0", protocolVersions: ["2.0"] });
    expect(() => negotiateCapabilities(local, peer)).toThrow(
      new CapabilityNegotiationError(
        "no mutually-supported protocol version (local: 1.0; peer: 2.0)",
      ),
    );
  });

  it("throws when there is no common wire format: neither could read the other's documents", () => {
    const local = caps({ wireFormats: ["application/json"] });
    const peer = caps({ wireFormats: ["application/cbor"] });
    expect(() => negotiateCapabilities(local, peer)).toThrow(CapabilityNegotiationError);
    expect(() => negotiateCapabilities(local, peer)).toThrow(/no common wire format/);
  });

  it("agrees with no delivery mode in common: the subscriber asks for none the peer lacks", () => {
    const negotiated = negotiateCapabilities(
      caps({ deliveryModes: ["webhook"] }),
      caps({ deliveryModes: ["pull"] }),
    );
    expect(negotiated.deliveryModes).toEqual([]);
  });

  it("compares versions numerically, not lexically (10 > 9)", () => {
    const local = caps({ protocolVersion: "1.9", protocolVersions: ["1.9", "1.10"] });
    const peer = caps({ protocolVersion: "1.10", protocolVersions: ["1.9", "1.10"] });
    expect(negotiateCapabilities(local, peer).protocolVersion).toBe("1.10");
  });

  it("shares only the kernel (not an error) when no kind or property is common", () => {
    const negotiated = negotiateCapabilities(
      caps({ schemaVersions: ["kernel@1.0", "situation/incident@1.0"] }),
      caps({ schemaVersions: ["kernel@1.0", "situation/alert@1.0"] }),
    );
    expect(negotiated.schemaVersions).toEqual(["kernel@1"]);
  });

  it("throws when the kernels differ in major: no record class could be exchanged", () => {
    expect(() =>
      negotiateCapabilities(
        caps({ schemaVersions: ["kernel@1.0", "situation/incident@1.0"] }),
        caps({ schemaVersions: ["kernel@2.0", "situation/incident@1.0"] }),
      ),
    ).toThrow(/no shared kernel major/);
  });
});
