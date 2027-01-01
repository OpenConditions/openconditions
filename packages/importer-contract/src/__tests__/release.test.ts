import { describe, expect, it } from "vitest";
import {
  CAPABILITIES,
  PROTOCOL_VERSION,
  parseRelease,
  RELEASE_FORMAT,
  RELEASE_LIMITS,
  type ReleaseManifest,
  SLOT_MAY_DIFFER_IN,
  type SlotDescriptor,
  STATE_MAY_DIFFER_IN,
  type StateDescriptor,
  slotAgreement,
  UnsupportedRelease,
} from "../index.js";

const pair = { core: "1.2.3", execution: "x1", schema: 123 };
const HOST = { pair, protocol: PROTOCOL_VERSION, capabilities: CAPABILITIES, model: "0.1.0" };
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
  testedHosts: [pair],
  ordinary: [],
  protocol: PROTOCOL_VERSION,
  capabilities: ["status"],
  model: "0.1.0",
  artifacts: [artifact()],
  files: [{ path: "feeds/charging/fr.jsonc", use: "catalogue", digest: digest("b"), bytes: 20 }],
  slots: { "charging/irve": { kind: "features" } },
  auxiliary: {},
  feedIds: [],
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
    const described = { artifacts: readers, auxiliary: { "roads/osm-ways": {} } };
    expect(() => read(manifest(described))).toThrow("roads/osm-ways belongs to both");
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
    const served = (over: object) => ({
      artifacts: [
        artifact({
          slots: [{ slot: "charging/irve", modes: ["full"], decoders: [], plan: false, ...over }],
        }),
      ],
    });
    const state = { version: 2, reads: [1] };
    const described = (over: object) => ({ slots: { "charging/irve": over } });
    expect(() => read(manifest({ ...served({ state }), ...described({ state: {} }) }))).toThrow(
      "does not read the state it writes",
    );
    const sound = { state: { version: 2, reads: [1, 2] } };
    expect(() => read(manifest(served(sound)))).toThrow("keeps a state that is not described");
    expect(() => read(manifest(described({ state: {} })))).toThrow("keeps a state that is not");
    expect(() => read(manifest(served({ plan: true })))).toThrow("plans requests that are not");
    const whole = {
      ...served({ ...sound, plan: true }),
      ...described({ state: {}, acquisition: {} }),
    };
    expect(read(manifest(whole)).sequence).toBe(7);
    const auxiliary = ["charging/registry"];
    expect(() => read(manifest({ artifacts: [artifact({ auxiliary })] }))).toThrow(
      "charging/registry is not described",
    );
  });

  it("bounds ordinary slots to a dedicated full Node reader with no other powers", () => {
    const named = { slot: "charging/irve", products: ["charging"] };
    const served = { slot: named.slot, modes: ["full"], plan: false, decoders: [] };
    const reader = (over: object = {}) => artifact({ slots: [served], capabilities: [], ...over });
    const valid = {
      ordinary: [named],
      artifacts: [reader()],
      slots: { [named.slot]: { modes: ["full"] } },
    };
    expect(read(manifest(valid)).ordinary).toEqual([named]);
    for (const ordinary of [
      [named, named],
      [{ ...named, roles: {} }],
      [{ ...named, slot: "roads/bad--name" }],
      [{ ...named, products: [] }],
      [{ ...named, products: ["charging", "charging"] }],
    ]) {
      expect(() => read(manifest({ ...valid, ordinary }))).toThrow();
    }
    for (const over of [
      { family: "charging/other" },
      { target: "native", platform: "linux-x64-static" },
      { slots: [{ ...served, modes: ["status"] }] },
      { slots: [{ ...served, decoders: ["sites"] }] },
      { capabilities: ["status"] },
    ]) {
      expect(() => read(manifest({ ...valid, artifacts: [reader(over)] }))).toThrow(
        /charging\/irve/,
      );
    }
  });

  it("requires a tested Core patch, execution and database together, even with compatible protocols", () => {
    const patches = [
      { ...pair, core: "1.2.2" },
      { ...pair, execution: "x2" },
      { ...pair, schema: 124 },
    ];
    const other = manifest({ testedHosts: patches });
    expect(() => read(other)).toThrow(UnsupportedRelease);
    expect(() => read(other)).toThrow(/not tested.*1.2.3/);
    expect(read(other, { ...HOST, pair: patches[0]! }).sequence).toBe(7);
    for (const testedHosts of [[], [pair, pair], [{ ...pair, core: "1.2.*" }], undefined]) {
      expect(() => read(manifest({ testedHosts }))).toThrow();
    }
  });

  it("refuses duplicate manifest members even when the last one would be supported", () => {
    const bytes = Buffer.from(
      JSON.stringify(manifest()).replace('{"format"', '{"testedHosts":[],"format"'),
    );
    expect(() => parseRelease(bytes, HOST)).toThrow();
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

describe("what a host and a reader agree on", () => {
  /** A slot with every field there is: a new one does not typecheck until it is here. */
  const SLOT: Required<SlotDescriptor> = {
    id: "irve",
    family: "irve",
    target: "native",
    kind: "features",
    products: ["charging"],
    produces: { kinds: ["charging_site"], properties: [] },
    outputs: { sites: { title: "Sites", components: true } },
    places: "points",
    modes: ["full"],
    roles: { main: { required: true } },
    facts: { cadenceSec: "required" },
    operations: { index: { role: "main", arguments: {}, most: 1 } },
    acquisition: {
      name: "IRVE",
      rounds: 1,
      requests: 1,
      answerBytes: 1,
      totalBytes: 1,
      timeoutSec: 1,
    },
    state: { version: 1, reads: [1], maxBytes: 1024 },
    messageWindow: {
      role: "main",
      operation: "index",
      keepSec: 1,
      aheadSec: 1,
      messages: 1,
      bytes: 1,
    },
    limits: { decodedBytes: 1000 },
    lane: "small",
    sourceFormats: ["other"],
    delivery: "generation",
    completeness: { absence: "stated" },
    cellReach: "circle",
    transient: "restated",
    retention: { raw: "never" },
    coherent: true,
    pacing: "cache-lifetime",
    shownWhile: "http-fresh",
    credits: "issuer",
    claims: { scheme: "emi3", extras: ["id"] },
    transactionalRoles: true,
    atomicCandidate: true,
    reparseUnchanged: true,
    atomicMeasurements: true,
    sourceClock: true,
    ordersReports: true,
    alsoRequests: ["https://example.org/"],
  };
  const STATE: Required<StateDescriptor> = {
    version: 1,
    reads: [1],
    checked: true,
    maxBytes: 1024,
    documents: "bodies",
  };
  const other = (value: unknown): unknown =>
    typeof value === "number" ? value + 1 : Array.isArray(value) ? [] : undefined;

  it.each(Object.keys(SLOT) as (keyof SlotDescriptor)[])(
    "holds them to the same %s, or says why not",
    (field) => {
      const { [field]: _, ...rest } = SLOT;
      const agreed = slotAgreement(rest as SlotDescriptor);
      if (Object.hasOwn(SLOT_MAY_DIFFER_IN, field)) expect(agreed).toEqual(slotAgreement(SLOT));
      else expect(agreed).not.toEqual(slotAgreement(SLOT));
    },
  );

  it.each(Object.keys(STATE) as (keyof StateDescriptor)[])(
    "holds them to the same %s of a state, or says why not",
    (field) => {
      const of = (state: StateDescriptor) => slotAgreement({ ...SLOT, state });
      const changed = of({ ...STATE, [field]: other(STATE[field]) } as StateDescriptor);
      if (Object.hasOwn(STATE_MAY_DIFFER_IN, field)) expect(changed).toEqual(of(STATE));
      else expect(changed).not.toEqual(of(STATE));
    },
  );

  it("tells a state that is kept from none, whatever its versions", () => {
    const { state: _, ...stateless } = SLOT;
    expect(slotAgreement(stateless as SlotDescriptor)).not.toHaveProperty("state");
    expect(
      slotAgreement({ ...SLOT, state: { version: 1, reads: [1], maxBytes: 1 } }),
    ).toHaveProperty("state");
  });
});
