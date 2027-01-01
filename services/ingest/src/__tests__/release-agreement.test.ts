import {
  auxiliaryAgreement,
  type ReleaseManifest,
  type SlotDescriptor,
  slotAgreement,
} from "@openconditions/importer-contract";
import { describe, expect, it } from "vitest";
import { releaseArtifacts } from "../importers/artifacts.js";
import { AUXILIARY, SLOTS, slotMismatch } from "../importers/registry.js";
import { TRUSTED_CHECKS } from "../pipeline/trusted-checks.js";

/** A release of this service's own descriptors, but for what a test has it built against. */
function release(
  over: Record<string, Partial<SlotDescriptor>> = {},
  written: Record<string, number> = {},
): Pick<ReleaseManifest, "sequence" | "slots" | "artifacts" | "ordinary"> {
  const slots = [...SLOTS].map(([key, slot]) => [key, slotAgreement({ ...slot, ...over[key] })]);
  const served = [...SLOTS].map(([slot, { state }]) => ({
    slot,
    modes: [],
    decoders: [],
    plan: false,
    ...(state ? { state: { version: written[slot] ?? state.version, reads: [1] } } : {}),
  }));
  return {
    sequence: 9,
    ordinary: [],
    slots: Object.fromEntries(slots),
    artifacts: [{ slots: served }] as unknown as ReleaseManifest["artifacts"],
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
