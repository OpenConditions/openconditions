import { createHash } from "node:crypto";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodersOf, slotFacts } from "@openconditions/importer-contract";
import { type DecodedRecords, PUN_BUDGET } from "@openconditions/ingest-framework";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INGEST_DOMAINS } from "../domains.js";
import { artifactFor, releaseArtifacts } from "../importers/artifacts.js";
import { runAuxiliary } from "../importers/auxiliary.js";
import { confine } from "../importers/confine.js";
import type { DecodeResult } from "../importers/decode.js";
import { listGeneration } from "../importers/generation.js";
import { AUXILIARY, SLOTS } from "../importers/registry.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { tryRelease } from "../instance/preflight.js";
import { attributionStamp } from "../pipeline/publish.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { measuredNative, readCompiled, testImporters } from "./helpers/importers.js";
import {
  bodyOf,
  given,
  feedOf as ledgerFeed,
  ledgerFeeds,
  ledgerRun,
  plannedRun,
  readTable,
} from "./helpers/ledger-run.js";
import {
  checkCatalogue,
  qualificationLedger,
  qualificationRelease,
  releaseInventory,
} from "./helpers/qualify.js";
import type { Call, SlotEntry } from "./ledger/entry.js";

/**
 * Nothing a source answers with is read outside a built importer, and nothing a
 * built importer serves goes untried. The ledger beside this test says what
 * there is. Exercise the checkout, a release build or a pinned archive, once
 * with a fixture and once with a sign-in page in place of each body.
 * What a format does with a record it cannot use is the skip gate's to show.
 */

const release = await qualificationRelease(process.env);
const catalog = release ? await checkCatalogue(release) : REPO_CATALOG;
const { SLOT_LEDGER, AUXILIARY_LEDGER, OTHER_DECODERS } = await qualificationLedger(
  release,
  process.env,
);
const { slots, auxiliary } = release
  ? releaseInventory(release.manifest, SLOT_LEDGER, AUXILIARY_LEDGER)
  : { slots: SLOTS, auxiliary: AUXILIARY };
const checkout = !process.env["OPENCONDITIONS_QUALIFY_FIXTURES"];
const feeds = ledgerFeeds(catalog, slots);
const feedOf = (key: string, feed: Call["feed"]) => ledgerFeed(key, feed, feeds);
const runner = release
  ? createImporterRunner({ artifacts: releaseArtifacts(release) })
  : testImporters();

if (release)
  beforeAll(async () => {
    if (!(await confine())) throw new Error("release qualification requires the Linux launcher");
    const { manifest } = release;
    const families = [...new Set(manifest.artifacts.map((a) => a.family))];
    expect(await tryRelease(runner, release, families)).toBeUndefined();
  }, 180000);
afterAll(() => runner.close());

// Leave the real release and its warm children intact. A new process must
// depend on the selected file even with the original digest and cached inputs.
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "oc-ledger-"));
  await writeFile(join(directory, "damaged"), "x");
  return () => rm(directory, { recursive: true, force: true });
});

async function selectedDigest(key: string) {
  const family = `${key.split("/")[0]}/${slots.get(key)!.family}`;
  return release
    ? artifactFor(release.manifest.artifacts, family).digest
    : (await runner.artifact(family)).digest;
}

async function requireReader(invoke: (cold: ImporterRunner) => Promise<unknown>) {
  for (const [file, refusal] of [
    ["absent", "has no file"],
    ["damaged", "is not the bytes it is listed by"],
  ] as const) {
    const cold = createImporterRunner({
      artifacts: {
        current: async (family) => {
          const selected = await runner.artifact(family);
          const path = join(directory, file);
          // Keep the advertised size so the digest has to catch the change.
          if (file === "damaged") await truncate(path, selected.bytes);
          return { ...selected, path };
        },
      },
    });
    try {
      await expect(invoke(cold)).rejects.toThrow(refusal);
    } finally {
      await cold.close();
    }
  }
}

const entries = Object.entries(SLOT_LEDGER);
const callable = entries.filter((e): e is [string, SlotEntry & { full: Call }] => !!e[1].full);
const SIGN_IN = Buffer.from("<!doctype html><html><body>Please sign in</body></html>");
/** The same roles, each with a page that is no data. */
const refused = (payloads: Call["payloads"]): Call["payloads"] =>
  Object.fromEntries(Object.keys(payloads).map((role) => [role, SIGN_IN]));

/** A body that is no answer fails the decode, or gives nothing that could be published. */
async function expectNothing(run: Promise<DecodeResult>): Promise<void> {
  const settled = await run.then(
    ({ output }) => given(output),
    () => ({}),
  );
  expect(settled).toEqual({});
}

/** Check the identity and catalogue credit of every draft before publication. */
function expectPublishable(
  key: string,
  entry: SlotEntry,
  output: DecodedRecords,
  call: Pick<Call, "feed" | "at">,
) {
  const feed = feedOf(key, call.feed);
  const stamp = attributionStamp(feed, new Date(call.at));
  const classes = Object.keys(given(output));
  if (entry.kind === "situations") expect(classes).toEqual(["situations"]);
  if (entry.kind === "features") expect(classes).not.toContain("situations");
  for (const draft of [
    ...output.situations,
    ...output.features,
    ...output.observations,
    ...output.offers,
  ]) {
    expect(String(draft["id"])).toContain(feed.id);
    expect(stamp(draft)["provenance"]).toMatchObject({
      sourceId: feed.id,
      attribution: { name: feed.name, license: feed.license },
    });
  }
}

describe("the ledger", () => {
  it("has every slot of the registry and no other", () => {
    if (checkout) expect(Object.keys(SLOT_LEDGER).sort()).toEqual([...SLOTS.keys()].sort());
    else expect(Object.keys(SLOT_LEDGER).sort()).toEqual([...slots.keys()].sort());
  });

  it("uses a feed of the named slot for each fixture", () => {
    for (const [key, entry] of entries) {
      for (const call of [entry.full, entry.planned]) {
        if (call) expect(feedOf(key, call.feed).format, key).toBe(key.split("/")[1]);
      }
    }
  });

  it("says of each slot what its descriptor says", () => {
    const declared = [...slots].map(([key, slot]) => [
      key,
      {
        kind: slot.kind,
        delivery: slotFacts(slot).delivery,
        modes: slot.modes.filter((mode) => mode !== "cell" && mode !== "full").sort(),
        decoders: decodersOf(slot).length > 0,
        native: slot.target === "native",
      },
    ]);
    const entered = entries.map(([key, entry]) => [
      key,
      {
        kind: entry.kind,
        delivery: entry.delivery ?? "roles",
        modes: [...(entry.status ? ["status"] : []), ...(entry.stream ? ["stream"] : [])],
        decoders: entry.full?.tables !== undefined,
        native: entry.native === true,
      },
    ]);
    expect(Object.fromEntries(entered)).toEqual(Object.fromEntries(declared));
  });

  it("runs every slot, by a payload or by its reader's plan", () => {
    const idle = entries.filter(([, entry]) => !entry.full && !entry.planned);
    expect(idle.map(([key]) => key)).toEqual([]);
    const plans = [...slots].filter(([, slot]) => slot.acquisition !== undefined);
    const planned = entries.filter(([, entry]) => entry.planned || entry.delivery === "generation");
    expect(planned.map(([key]) => key).sort()).toEqual(plans.map(([key]) => key).sort());
  });

  it("knows the slots no approved feed uses", () => {
    const used = new Set(catalog.feeds.map(({ domain, format }) => `${domain}/${format}`));
    const unused = entries.filter(([, entry]) => entry.candidate === false).map(([key]) => key);
    expect(unused.sort()).toEqual([...slots.keys()].filter((key) => !used.has(key)).sort());
    if (checkout) expect(unused).toHaveLength(6);
  });

  it("has every reference decoder, auxiliary operation and catalogue resolver", () => {
    const decoders = [...slots].flatMap(([key, slot]) =>
      decodersOf(slot).map((d) => `${key} ${d}`),
    );
    const entered = callable.flatMap(([key, { full }]) => [
      ...Object.values(full.tables ?? {}).map(({ decoder }) => `${key} ${decoder}`),
      ...Object.keys(OTHER_DECODERS).filter((name) => name.startsWith(`${key} `)),
    ]);
    expect(entered.sort()).toEqual(decoders.sort());
    if (checkout) expect(entered).toHaveLength(9);
    expect(Object.keys(AUXILIARY_LEDGER).sort()).toEqual(
      [...(checkout ? AUXILIARY : auxiliary).values()].sort(),
    );
    const resolvers = INGEST_DOMAINS.flatMap(({ resolvers = [] }) => resolvers.map(({ id }) => id));
    expect(
      Object.values(AUXILIARY_LEDGER)
        .flatMap(({ resolver }) => resolver ?? [])
        .sort(),
    ).toEqual(resolvers.sort());
  });
});

// The first call of a family builds its artifact.
describe("a built importer", { timeout: 60_000 }, () => {
  it.each(callable)(
    "%s reads its fixture, and nothing out of a sign-in page",
    async (key, entry) => {
      const { full, status, stream } = entry;
      const run = await ledgerRun(runner, key, entry, feeds);
      const digest = await selectedDigest(key);
      const whole = await run.full();
      expect(whole.importer).toBe(digest);
      expect(given(whole.output)).toEqual(full.gives);
      expectPublishable(key, entry, whole.output, full);
      await requireReader((cold) => run.withReader(cold).full());
      await expectNothing(run.full(refused(full.payloads)));

      if (stream) {
        const streamed = await run.stream();
        expect(streamed.importer).toBe(digest);
        expect(streamed.output).toEqual(whole.output);
        await requireReader((cold) => run.withReader(cold).stream());
        await expectNothing(run.stream(SIGN_IN));
        const document = bodyOf(full.payloads["main"] as string);
        const half = document.subarray(0, document.length / 2);
        await expect(run.stream(half)).rejects.toThrow();
      }
      if (status) {
        const index = whole.statusIndex;
        if (index === undefined) throw new Error(`${key} gave no index to place its states`);
        expect(index.importer).toBe(digest);
        const live = await run.status(index);
        expect(live.importer).toBe(digest);
        await requireReader((cold) => run.withReader(cold).status(index));
        expect(given(live.output)).toEqual(status.gives);
        expect(live.output.features).toEqual([]);
        expectPublishable(key, entry, live.output, full);
        // The full answer can also have static readings. Reusing the index
        // must preserve every returned reading except for the declared delta.
        const byId = new Map(whole.output.observations.map((draft) => [draft["id"], draft]));
        const changes = [];
        for (const reading of live.output.observations) {
          const prior = byId.get(reading["id"]);
          if (prior) {
            expect(reading).toEqual(prior);
            byId.delete(reading["id"]);
          } else changes.push(reading);
        }
        expect(changes).toHaveLength(status.changes?.length ?? 0);
        for (const change of status.changes ?? []) {
          expect(changes).toContainEqual(expect.objectContaining(change));
          expect([...byId.values()]).toContainEqual(
            expect.objectContaining({ subject: change["subject"], property: change["property"] }),
          );
        }
        if (key === "charging/irve") {
          // A successful empty status list can end every live reading after confirmation.
          for (const body of [
            SIGN_IN,
            Buffer.from("Unavailable, try again later"),
            Buffer.from("station;bogus\nxxx;bbb\n"),
          ])
            await expect(run.status(index, { status: body })).rejects.toThrow();
          const header = Buffer.from("id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage\n");
          expect((await run.status(index, { status: header })).output.observations).toEqual([]);
        } else await expectNothing(run.status(index, refused(status.payloads)));
      }
      for (const [role, input] of Object.entries(full.tables ?? {})) {
        const { decoder } = input;
        expect(run.tables[role]?.table.importer).toBe(digest);
        await requireReader((cold) => readTable(cold, run.feed, full.at, role, input));
        const garbage = readTable(runner, run.feed, full.at, role, { decoder, document: SIGN_IN });
        // A table nothing can be placed by is as good as none.
        const table = await garbage.catch(() => undefined);
        expect(table?.digest).not.toBe(run.tables[role]?.table.digest);
      }
    },
  );

  it.each(Object.entries(OTHER_DECODERS))("%s reads a table", async (name, { feed, document }) => {
    const [key, decoder] = name.split(" ") as [string, string];
    const read = (reader: ImporterRunner) =>
      readTable(reader, feedOf(key, feed), "2026-07-31T12:00:00Z", "sites", {
        decoder,
        document,
      });
    const table = await read(runner);
    expect(table.importer).toBe(await selectedDigest(key));
    await requireReader(read);
    // A native reader's table is in a form of its own, which its own tests read.
    if (
      slots.get(key)?.target === "native" &&
      (release || (await measuredNative()) !== undefined)
    ) {
      expect(table.data.length).toBeGreaterThan(0);
    } else {
      expect(readCompiled<Map<string, unknown>>(table).size).toBe(1);
    }
  });

  it.each([...auxiliary])("$id is served, and refuses a sign-in page", async (operation, key) => {
    const { body, arguments: args = {}, gives } = AUXILIARY_LEDGER[key]!;
    const read = (reader: ImporterRunner) =>
      runAuxiliary(reader, operation, { body: bodyOf(body), arguments: args });
    const items = await read(runner);
    await requireReader(read);
    expect(items).toHaveLength(gives);
    const none = await runAuxiliary(runner, operation, { body: SIGN_IN, arguments: args }).catch(
      () => [],
    );
    expect(none).toEqual([]);
  });

  it.each(entries.filter(([, entry]) => entry.planned))(
    "%s plans its requests, and gives nothing once each is a sign-in page",
    async (key, entry) => {
      const { planned } = entry;
      const { asked, result } = await plannedRun(runner, key, planned!, feeds);
      await requireReader((cold) => plannedRun(cold, key, planned!, feeds));
      expect(result.importer).toBe(await selectedDigest(key));
      expect(asked).toEqual(planned!.asks);
      expect(given(result.output)).toEqual(planned!.gives);
      expectPublishable(key, entry, result.output, planned!);
      const refusedRun = plannedRun(runner, key, { ...planned!, answer: () => SIGN_IN }, feeds);
      await expect(refusedRun).rejects.toThrow();
    },
  );

  it.runIf(slots.has("charging/pun"))(
    "lists the files of a generation from its index, and nothing from another",
    async () => {
      const { full } = SLOT_LEDGER["charging/pun"]!;
      const feed = feedOf("charging/pun", full!.feed);
      const [index, file] = full!.payloads["main"] as Buffer[];
      const list = (body: Buffer) => listGeneration(runner, feed, body, full!.at);
      const md5 = createHash("md5").update(file!).digest("hex");
      expect(await list(index!)).toEqual([
        {
          url: "https://cruscotto-italia.dati.gov.it/data/pun/092090.json",
          size: file!.length,
          md5,
          stated: {
            municipality: "092090",
            size: file!.length,
            md5,
            generation: "2026-11-06T07:08:53.000Z",
          },
        },
      ]);
      await requireReader((cold) => listGeneration(cold, feed, index!, full!.at));
      await expect(list(SIGN_IN)).rejects.toThrow();
      const listing = JSON.parse(index!.toString()) as {
        sources: { pun: { files: { key: string; size: number; md5: string }[] } };
      };
      const { files } = listing.sources.pun;
      const [entry] = files;
      files[0] = { ...entry!, key: "pun/../../secret.json" };
      await expect(list(Buffer.from(JSON.stringify(listing)))).rejects.toThrow();
      // More files than one round may ask for.
      listing.sources.pun.files = Array.from({ length: 2500 }, (_, i) => ({
        ...entry!,
        size: 10,
        key: `pun/${100_000 + i}.json`,
      }));
      const many = await list(Buffer.from(JSON.stringify(listing)));
      expect(new Set(many.map(({ url }) => url)).size).toBe(2500);
      const other = SLOT_LEDGER["charging/irve"]?.full;
      if (other)
        await expect(
          listGeneration(runner, feedOf("charging/irve", other.feed), index!, full!.at),
        ).rejects.toThrow(/lists no files/);
    },
  );

  it.runIf(slots.has("charging/pun"))(
    "holds the mirror's account to what its slot declares",
    () => {
      const { acquisition } = slots.get("charging/pun")!;
      expect(acquisition).toMatchObject({
        requests: PUN_BUDGET.requests,
        totalBytes: PUN_BUDGET.bytes,
        timeoutSec: PUN_BUDGET.elapsedMs / 1000,
      });
    },
  );
});
