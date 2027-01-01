import { type ReleaseManifest, slotAgreement } from "@openconditions/importer-contract";
import { describe, expect, it } from "vitest";
import { requestsOf } from "../acquisition/requests.js";
import { largeSource } from "../capacity/sizing.js";
import { slotOf } from "../domains.js";
import { ordinaryDeclarations, ordinarySlot } from "../importers/ordinary.js";
import { DOMAINS, SLOTS, slotMismatch } from "../importers/registry.js";
import { releaseCatalog } from "../releases/catalog.js";
import { assertSlotFormat } from "../source-formats.js";
import { CATALOGUE } from "./helpers/instance.js";
import { memoryRelease } from "./helpers/releases.js";

import { feed, key, slot } from "./helpers/river.js";

const ordinary = { slot: key, products: ["events"] };
const build = (over: Partial<ReleaseManifest> = {}, definition: object = {}) =>
  memoryRelease(2, {
    readers: [
      {
        family: key,
        code: Buffer.from("reader"),
        slots: [{ slot: key, modes: ["full"], decoders: [], plan: false }],
      },
    ],
    files: {
      ...CATALOGUE,
      "feeds/roads/lu.jsonc": JSON.stringify({
        $schema: "../schema/roads.schema.json",
        feeds: [{ ...feed, ...definition }],
      }),
    },
    over: { ordinary: [ordinary], slots: { [key]: slotAgreement(slot) }, ...over },
  });

describe("a format delivered by one release", () => {
  it("uses only the host's ordinary snapshot rules, including after a feed is copied", async () => {
    const release = build();
    const catalog = await releaseCatalog(release);
    const source = catalog.feeds.find((f) => f.id === "lu-bridge-events")!;
    expect(slotOf({ ...source })).toEqual(slot);
    expect(requestsOf(source).manner).toMatchObject({ ordinary: { kind: "situations" } });
    expect(ordinaryDeclarations(release.manifest.artifacts, new Map([[key, slot]]))).toEqual([
      ordinary,
    ]);
    expect(slotMismatch(release.manifest, key)).toBeUndefined();
    expect(() => assertSlotFormat(source, "river")).not.toThrow();
    expect(() => assertSlotFormat(source, "open511")).toThrow(/undeclared/);
    expect(SLOTS.has(key)).toBe(false);
    expect(() => slotOf({ id: source.id, domain: "roads", format: "river" })).toThrow(/unknown/);
    await expect(releaseCatalog(build({ ordinary: [] }))).rejects.toThrow(/river/);
    expect(slotOf(source)).toEqual(slot);
  });

  it("can use the IRVE status and tariff roles only as a whole host profile", async () => {
    const family = "charging/irve-new";
    const original = SLOTS.get("charging/irve")!;
    const added = { ...original, id: "irve-new", family: "irve-new" };
    const make = (plan = false) =>
      memoryRelease(2, {
        readers: [
          {
            family,
            code: Buffer.from("reader"),
            slots: [{ slot: family, modes: ["full", "status"], decoders: [], plan: false }],
          },
        ],
        files: {
          ...CATALOGUE,
          "feeds/charging/fr.jsonc": CATALOGUE["feeds/charging/fr.jsonc"]!.replace(
            '"format": "irve"',
            '"format": "irve-new"',
          ).replace('"status": {', plan ? '"status": {"plan":"custom",' : '"status": {'),
        },
        over: {
          ordinary: [{ slot: family, products: ["charging"] }],
          slots: { [family]: slotAgreement(added) },
        },
      });
    const signed = make();
    const catalog = await releaseCatalog(signed);
    await expect(releaseCatalog(make(true))).rejects.toThrow(/without a plan/);
    const source = catalog.feeds.find((f) => f.id === "fr-irve-charging")!;
    expect(slotOf(source)).toEqual(added);
    expect(largeSource(source)).toBe(true);
    expect(requestsOf(source).manner).toEqual({ ordinary: slotAgreement(added) });
    expect(ordinaryDeclarations(signed.manifest.artifacts, new Map([[family, added]]))).toEqual(
      signed.manifest.ordinary,
    );
    expect(ordinarySlot(DOMAINS, "charging/irve", ["charging"], slotAgreement(original))).toBe(
      original,
    );
    expect(() =>
      ordinarySlot(DOMAINS, family, ["charging"], { ...slotAgreement(added), lane: "small" }),
    ).toThrow(/irve-new/);
    expect(() =>
      ordinarySlot(DOMAINS, family, ["charging"], {
        ...slotAgreement(added),
        roles: {
          main: { required: true },
          status: { required: false, status: true },
          tariffs: { required: true },
        },
      }),
    ).toThrow(/irve-new/);
  });

  it.each([
    "roads/us-511",
    "roads/sevas",
    "roads/datex2-sites",
    "roads/osm-extract-ways",
    "unknown/river",
  ])("cannot occupy %s", (key) => {
    expect(() =>
      ordinarySlot(
        DOMAINS,
        key,
        ["events"],
        slotAgreement({ ...slot, family: key.split("/")[1]! }),
      ),
    ).toThrow();
  });

  it.each<ReleaseManifest["slots"][string]>([
    { limits: { records: 1_000_000 } },
    { sourceFormats: ["open511"] },
    { roles: { main: { required: false } } },
    { kind: "features" },
    { operations: {} },
    { claims: { scheme: "emi3", extras: ["id"] } },
    { completeness: { absence: "kept" } },
    { family: "us-511" },
    { facts: { endpointUrls: "optional" } },
  ])("rejects a reader asking for %j outside its host profile", async (extra) => {
    const agreement = { ...slotAgreement(slot), ...extra };
    await expect(async () =>
      releaseCatalog(build({ slots: { [key]: agreement } })),
    ).rejects.toThrow(/river/);
  });

  it("keeps the existing domain, role and product checks", async () => {
    await expect(releaseCatalog(build({}, { product: "conditions" }))).rejects.toThrow(
      /does not serve product/,
    );
    await expect(
      releaseCatalog(build({}, { endpoints: { other: feed.endpoints.main } })),
    ).rejects.toThrow(/required endpoint main/);
    await expect(
      releaseCatalog(build({ ordinary: [{ ...ordinary, products: ["flow"] }] })),
    ).rejects.toThrow(/river/);
    await expect(
      releaseCatalog(
        build({}, { endpoints: { main: { ...feed.endpoints.main, plan: "detail" } } }),
      ),
    ).rejects.toThrow();
  });
});

it("rejects every cell-only format with a literal bulk URL before any request", async () => {
  const cells = [...SLOTS].filter(([, slot]) => slot.modes.join() === "cell");
  expect(cells).toHaveLength(8);
  const release = build();
  for (const [key, slot] of cells) {
    const domain = key.split("/")[0]!;
    const definition = { ...feed, product: slot.products[0], format: slot.id };
    await expect(
      releaseCatalog(release, [{ domain, region: "lu", definition }]),
      key,
    ).rejects.toThrow(/requires on_demand/);
  }
});
