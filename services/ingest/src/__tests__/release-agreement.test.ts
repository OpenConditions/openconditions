import {
  auxiliaryAgreement,
  capabilitiesOf,
  type ImporterArtifact,
  NATIVE_PLATFORMS,
  parseRelease,
  type ReleaseManifest,
  type ServedSlot,
  type SlotDescriptor,
  slotAgreement,
} from "@openconditions/importer-contract";
import { describe, expect, it } from "vitest";
import { releaseArtifacts } from "../importers/artifacts.js";
import { AUXILIARY, SLOTS, servedSlot, slotMismatch } from "../importers/registry.js";
import { TRUSTED_CHECKS } from "../pipeline/trusted-checks.js";
import { HOST_SUPPORT } from "../releases/release.js";
import { memoryRelease } from "./helpers/releases.js";

/** A release of this service's own descriptors, but for what a test has it built against. */
function release(
  over: Record<string, Partial<SlotDescriptor>> = {},
  written: Record<string, number> = {},
): Pick<ReleaseManifest, "sequence" | "slots" | "artifacts" | "ordinary"> {
  const slots = [...SLOTS].map(([key, slot]) => [key, slotAgreement({ ...slot, ...over[key] })]);
  const artifacts = [...SLOTS].flatMap<ImporterArtifact>(([key, descriptor]) => {
    const served = servedSlot(key, descriptor);
    const version = written[key];
    if (version) served.state = { version, reads: [version] };
    const artifact = {
      family: `${key.split("/")[0]}/${descriptor.family}`,
      slots: [served],
      capabilities: capabilitiesOf([served]),
      file: "test.mjs",
      digest: "a".repeat(64),
      bytes: 1,
      data: [],
    };
    return descriptor.target === "native"
      ? NATIVE_PLATFORMS.map((platform) => ({ ...artifact, target: "native" as const, platform }))
      : [{ ...artifact, target: "node" as const }];
  });
  return {
    sequence: 9,
    ordinary: [],
    slots: Object.fromEntries(slots),
    artifacts,
  };
}

describe("a release built against another description of a slot", () => {
  it("is told from one built against this service's own", () => {
    for (const key of SLOTS.keys()) expect(slotMismatch(release(), key), key).toBeUndefined();
  });

  it.each<[string, string, Partial<SlotDescriptor>]>([
    ["keeps raw bodies or not", "weather/dwd-cdc-10min", { retention: { raw: "never" } }],
    ["publishes as a whole or not", "roads/sevas", { atomicCandidate: undefined as never }],
    ["lets records outlive the answer", "roads/caltrans-cms", { shownWhile: undefined as never }],
    ["keeps no state", "hazards/geonet", { state: undefined as never }],
    ["offers other outputs", "roads/datex2-measured", { outputs: {} }],
    ["decodes more", "roads/sevas", { limits: { decodedBytes: 1 } }],
  ])("is refused where it %s", (_what, key, over) => {
    expect(SLOTS.has(key), key).toBe(true);
    expect(slotMismatch(release({ [key]: over }), key)).toBe(
      `release 9 was built against another description of ${key} than this service has`,
    );
  });

  it("is refused where it writes a state the trusted checks cannot read", () => {
    const checked = [...SLOTS].filter(([, { state }]) => state?.checked).map(([key]) => key);
    expect(checked.sort()).toEqual(Object.keys(TRUSTED_CHECKS).sort());
    for (const key of checked) {
      expect(slotMismatch(release({}, { [key]: 2 }), key)).toBe(
        `release 9 writes the state of ${key} in version 2, which this service cannot check`,
      );
    }
  });
});

it("is not run for an operation of another description, which no feed's check would refuse", async () => {
  const [[operation, key]] = [...AUXILIARY] as [[Parameters<typeof auxiliaryAgreement>[0], string]];
  const artifact = {
    family: `${key.split("/")[0]}/${operation.family}`,
    target: "node",
    digest: "a".repeat(64),
    auxiliary: [key],
  } as unknown as ReleaseManifest["artifacts"][number];
  const source = (agreement: object) =>
    releaseArtifacts({
      digest: "b".repeat(64),
      manifest: {
        sequence: 9,
        artifacts: [artifact],
        auxiliary: { [key]: agreement } as ReleaseManifest["auxiliary"],
      },
      locate: async () => ({ ...artifact, path: "/" }),
    }).current(artifact.family);
  await expect(source(auxiliaryAgreement(operation))).resolves.toMatchObject({ path: "/" });
  await expect(
    source({ ...auxiliaryAgreement(operation), arguments: {}, limits: { records: 1 } }),
  ).rejects.toThrow(`another description of ${key}`);
});

describe("the host checks what each artifact actually serves", () => {
  const ocpi = "charging/ocpi";
  const native = "roads/datex2-measured";
  function fixture() {
    const node = {
      family: ocpi,
      code: Buffer.from("ocpi"),
      slots: [{ slot: ocpi, modes: ["full", "status"], decoders: [], plan: false } as ServedSlot],
    };
    const platforms = NATIVE_PLATFORMS.map((platform) => ({
      family: native,
      platform,
      code: Buffer.from(platform),
      slots: [
        {
          slot: native,
          modes: ["full", "stream", "reference"],
          decoders: ["datex2-sites", "france-comptage-csv"],
          plan: false,
        } as ServedSlot,
      ],
    }));
    return memoryRelease(1, { readers: [node, ...platforms] }).manifest;
  }
  it.each<[string, string, (artifacts: ImporterArtifact[]) => void]>([
    [
      "wrong family",
      ocpi,
      (a) => {
        a[0]!.family = "charging/other";
      },
    ],
    [
      "no status despite unchanged code",
      ocpi,
      (a) => {
        a[0]!.slots[0]!.modes = ["full"];
        a[0]!.capabilities = [];
      },
    ],
    [
      "missing capability",
      ocpi,
      (a) => {
        a[0]!.capabilities = [];
      },
    ],
    [
      "wrong decoder on the other platform",
      native,
      (a) => {
        a[2]!.slots[0]!.decoders = ["other"];
      },
    ],
    [
      "missing native platform",
      native,
      (a) => {
        a.pop();
      },
    ],
    [
      "node in place of native",
      native,
      (a) => {
        const { platform: _, ...one } = a[1] as Extract<ImporterArtifact, { target: "native" }>;
        a.splice(1, 2, { ...one, target: "node" });
      },
    ],
    [
      "a slot with no reader",
      ocpi,
      (a) => {
        a[0]!.slots = [];
        a[0]!.capabilities = [];
      },
    ],
  ])("rejects %s at intake and selection", (_why, key, change) => {
    const manifest = fixture();
    change(manifest.artifacts);
    expect(slotMismatch(manifest, key)).toContain(key);
    expect(() => parseRelease(Buffer.from(JSON.stringify(manifest)), HOST_SUPPORT)).toThrow(key);
  });
});
