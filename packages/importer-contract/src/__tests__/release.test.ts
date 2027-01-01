import { describe, expect, it } from "vitest";
import {
  CAPABILITIES,
  PROTOCOL_VERSION,
  parseRelease,
  RELEASE_FORMAT,
  RELEASE_LIMITS,
  type ReleaseManifest,
  slotAgreement,
  UnsupportedRelease,
} from "../index.js";

const HOST = { protocol: PROTOCOL_VERSION, capabilities: CAPABILITIES, model: "0.1.0" };
const digest = (fill: string) => fill.repeat(64);

const artifact = (over: object = {}) => ({
  family: "charging/irve",
  target: "node",
  file: "charging-irve.mjs",
  digest: digest("a"),
  bytes: 10,
  capabilities: ["status"],
  slots: [{ slot: "charging/irve", modes: ["full", "status"], decoders: [], plan: false }],
  data: [],
  ...over,
});

const manifest = (over: object = {}) => ({
  format: RELEASE_FORMAT,
  sequence: 7,
  protocol: PROTOCOL_VERSION,
  capabilities: ["status"],
  model: "0.1.0",
  artifacts: [artifact()],
  files: [{ path: "feeds/charging/fr.jsonc", use: "catalogue", digest: digest("b"), bytes: 20 }],
  slots: { "charging/irve": { kind: "features" } },
  retirements: [],
  provenance: {
    repository: "https://github.com/OpenConditions/openconditions",
    commit: null,
    lockfile: digest("c"),
    toolchain: { node: "26.15.1" },
  },
  ...over,
});

const read = (value: unknown, host = HOST): ReleaseManifest =>
  parseRelease(Buffer.from(JSON.stringify(value)), host);

describe("a release manifest", () => {
  it("is read whole, or not at all", () => {
    expect(read(manifest())).toMatchObject({ sequence: 7 });
    expect(() => read({ ...manifest(), hooks: { install: "sh" } })).toThrow("malformed");
    expect(() => parseRelease(Buffer.from("{"), HOST)).toThrow("no JSON");
    expect(() => parseRelease(Buffer.alloc(RELEASE_LIMITS.manifestBytes + 1), HOST)).toThrow(
      "too large",
    );
  });

  it.each([
    ["a parent directory", "feeds/../../etc/passwd"],
    ["an absolute path", "/etc/passwd"],
    ["a hidden file", "feeds/.npmrc"],
    ["another separator", "feeds\\charging\\fr.jsonc"],
    ["a path that differs by case alone", "feeds/charging/FR.jsonc"],
    ["an empty segment", "feeds//fr.jsonc"],
  ])("takes no path that is %s", (_what, path) => {
    const files = [{ path, use: "catalogue", digest: digest("b"), bytes: 20 }];
    expect(() => read(manifest({ files }))).toThrow("files.0.path");
  });

  it("gives every slot, family, operation and path one owner", () => {
    const slots = [{ slot: "charging/irve", modes: ["full"], decoders: [], plan: false }];
    const rival = artifact({ family: "charging/ocpi", file: "charging-ocpi.mjs", slots });
    expect(() => read(manifest({ artifacts: [artifact(), rival] }))).toThrow(
      "charging/irve belongs to both charging/irve and charging/ocpi",
    );
    const twin = artifact({ file: "other.mjs" });
    expect(() => read(manifest({ artifacts: [artifact(), twin] }))).toThrow(
      "the family charging/irve is listed twice",
    );
    const native = artifact({ target: "native", platform: "linux-x64-static", file: "irve.x64" });
    expect(() => read(manifest({ artifacts: [artifact(), native] }))).toThrow(
      "the family charging/irve is listed twice",
    );
    const platforms = ["linux-x64-static", "linux-arm64-static"].map((platform) =>
      artifact({ target: "native", platform, file: `irve.${platform}` }),
    );
    expect(read(manifest({ artifacts: platforms })).artifacts).toHaveLength(2);
    const [file] = manifest().files;
    expect(() => read(manifest({ files: [file, file] }))).toThrow("listed twice");
    const operation = { slots: [], capabilities: [], auxiliary: ["roads/osm-ways"] };
    const readers = ["a", "b"].map((name) =>
      artifact({ ...operation, family: `roads/${name}`, file: `${name}.mjs` }),
    );
    expect(() => read(manifest({ artifacts: readers }))).toThrow("roads/osm-ways belongs to both");
  });

  it("holds each file to the place of its use", () => {
    const file = { path: "feeds/charging/fr.jsonc", digest: digest("b"), bytes: 20 };
    for (const use of ["notice", "resolver-snapshot"]) {
      expect(() => read(manifest({ files: [{ ...file, use }] }))).toThrow("is no place for a");
    }
  });

  it("is bounded in number and size before any of it is read", () => {
    const large = { path: "notices/a", use: "notice", digest: digest("b") };
    expect(() =>
      read(manifest({ files: [{ ...large, bytes: RELEASE_LIMITS.contentBytes + 1 }] })),
    ).toThrow("files.0.bytes");
    const files = Array.from({ length: 9 }, (_, i) => ({
      ...large,
      path: `notices/${i}`,
      bytes: RELEASE_LIMITS.contentBytes,
    }));
    expect(() => read(manifest({ files }))).toThrow("too large together");
    const bytes = RELEASE_LIMITS.contentBytes + 1;
    expect(() => read(manifest({ artifacts: [artifact({ bytes })] }))).toThrow("is too large");
  });

  it("describes what each reader needs and the state it keeps", () => {
    expect(() => read(manifest({ slots: {} }))).toThrow("charging/irve is not described");
    expect(() => read(manifest({ capabilities: [] }))).toThrow("needs status unsaid");
    const state = { version: 2, reads: [1] };
    const slots = [{ slot: "charging/irve", modes: ["full"], decoders: [], plan: false, state }];
    expect(() => read(manifest({ artifacts: [artifact({ slots })] }))).toThrow(
      "does not read the state it writes",
    );
  });

  it("is refused by name where the host lacks what it needs", () => {
    const refused = (over: object) => () => read(manifest(over));
    expect(refused({ protocol: 2 })).toThrow(UnsupportedRelease);
    expect(refused({ protocol: 2 })).toThrow("speak protocol 2, this service 1");
    expect(refused({ capabilities: ["status", "telepathy"] })).toThrow("need telepathy");
    expect(refused({ model: "0.2.0" })).toThrow("write model 0.2.0, this service stores 0.1.0");
    expect(read(manifest({ model: "0.1.9" })).model).toBe("0.1.9");
    expect(refused({ format: "openconditions-importers/2" })).toThrow("is written in");
  });
});

it("agrees with a reader on what it is given, not on what the host makes of it", () => {
  const slot = {
    id: "irve",
    family: "irve",
    kind: "features",
    products: ["charging"],
    modes: ["full"],
    roles: { main: { required: true } },
  } as const;
  expect(slotAgreement(slot)).toEqual(slotAgreement({ ...slot, products: ["fuel"] }));
  expect(slotAgreement(slot)).not.toEqual(
    slotAgreement({ ...slot, facts: { cadenceSec: "required" } }),
  );
  // Whom its records may credit, and where its state keeps what the host empties.
  expect(slotAgreement({ ...slot, credits: "issuer" })).toMatchObject({ credits: "issuer" });
  const state = { version: 2, reads: [1, 2], maxBytes: 1024 };
  expect(slotAgreement({ ...slot, state })).toEqual(slotAgreement(slot));
  expect(slotAgreement({ ...slot, state: { ...state, documents: "bodies" } })).toMatchObject({
    documents: "bodies",
  });
});
