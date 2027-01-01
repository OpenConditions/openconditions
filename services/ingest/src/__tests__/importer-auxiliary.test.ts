import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OsmWay } from "@openconditions/road-network";
import {
  AUTOBAHN_INDEX,
  FINTRAFFIC_FREE_FLOW,
  FINTRAFFIC_STATIONS,
  OSM_EXTRACT_WAYS,
  OSM_OVERPASS_WAYS,
} from "@openconditions/roads/descriptor";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { entryOf, writeArtifact } from "../../tools/build-importers.js";
import type { ArtifactSource, InstalledArtifact } from "../importers/artifacts.js";
import { runAuxiliary } from "../importers/auxiliary.js";
import { AUXILIARY, families, SLOTS } from "../importers/registry.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { testImporters } from "./helpers/importers.js";

let directory: string;
let probe: InstalledArtifact;
const runners: ImporterRunner[] = [];

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "importer-auxiliary-"));
  probe = await writeArtifact({
    family: "roads/osm",
    entry: entryOf(fileURLToPath(new URL("./importers/probe-auxiliary.ts", import.meta.url))),
    directory,
    name: () => "probe.mjs",
    slots: [],
    auxiliary: ["roads/osm-extract-ways"],
  });
}, 60_000);
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function runnerOf(
  artifact: InstalledArtifact | undefined,
  opts: Omit<Parameters<typeof createImporterRunner>[0], "artifacts"> = {},
): ImporterRunner {
  const artifacts: ArtifactSource = {
    current: async (family) => {
      if (artifact?.family !== family) throw new Error(`no importer is installed for ${family}`);
      return artifact;
    },
  };
  const runner = createImporterRunner({ artifacts, ...opts });
  runners.push(runner);
  return runner;
}

const order = (runner: ImporterRunner, ...lines: string[]) =>
  runAuxiliary(runner, OSM_EXTRACT_WAYS, { body: Buffer.from(lines.join("\n")) });
const pidOf = async (runner: ImporterRunner) => (await order(runner, "pid"))[0]?.wayId;

async function* streamed(...parts: string[]): AsyncGenerator<Buffer> {
  for (const part of parts) yield Buffer.from(part);
}

describe("the registry", () => {
  it("gives every auxiliary operation one key and one family, apart from the slots", () => {
    const keys = [...AUXILIARY.values()];
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((key) => SLOTS.has(key))).toEqual([]);
    const built = families().flatMap(({ auxiliary }) => [...auxiliary.keys()]);
    expect(built.sort()).toEqual(keys.sort());
    expect(AUXILIARY.get(OSM_EXTRACT_WAYS)).toBe("roads/osm-extract-ways");
  });

  it("runs no operation a domain does not register", async () => {
    await expect(
      runAuxiliary(runnerOf(probe), { ...OSM_EXTRACT_WAYS }, { body: Buffer.from("") }),
    ).rejects.toThrow("no domain registers the operation osm-extract-ways");
  });
});

describe("an auxiliary operation", { timeout: 60_000 }, () => {
  it("answers while its body arrives, both past what may be on its way at once", async () => {
    const runner = runnerOf(probe);
    // 24 MB of ways out of 16 MB of orders: neither side may wait for the other to finish.
    const orders = `way ${"y".repeat(2700)}\n`.repeat(200);
    const ways = await runAuxiliary(runner, OSM_EXTRACT_WAYS, {
      body: streamed(...Array.from({ length: 30 }, () => orders)),
      bytes: 30 * orders.length,
    });
    expect(ways).toHaveLength(6000);
    expect(ways.every(({ wayId }, i) => wayId === i)).toBe(true);
  });

  it("keeps nothing of a body its reader refuses, and its child for the next", async () => {
    const runner = runnerOf(probe);
    const pid = await pidOf(runner);
    const refused = order(runner, "way", "refuse", "way");
    await expect(refused).rejects.toThrow(/no roads at/);
    await expect(refused).rejects.not.toThrow(/s3cret/);
    expect(await pidOf(runner)).toBe(pid);
  });

  it("keeps nothing of an answer with an item its descriptor does not allow", async () => {
    await expect(order(runnerOf(probe), "way", "invent")).rejects.toThrow(
      /answered roads\/osm-extract-ways with an item 1 that is none/,
    );
  });

  it("fails with its child, and starts another for the next", async () => {
    const runner = runnerOf(probe);
    const pid = await pidOf(runner);
    await expect(order(runner, "way", "die")).rejects.toThrow(/was killed by SIGABRT/);
    expect(await pidOf(runner)).not.toBe(pid);
  });

  it("is ended past its time", async () => {
    await expect(order(runnerOf(probe, { timeoutMs: 1500 }), "way", "hang")).rejects.toThrow(
      /timed out/,
    );
  });

  it("fails with the source of its body", async () => {
    async function* broken() {
      yield Buffer.from("way\n");
      throw new Error("the disk went away");
    }
    await expect(
      runAuxiliary(runnerOf(probe), OSM_EXTRACT_WAYS, { body: broken(), bytes: 4 }),
    ).rejects.toThrow("the disk went away");
  });

  it("needs an installed importer, of the bytes its release names, that has it", async () => {
    await expect(order(runnerOf(undefined), "way")).rejects.toThrow(
      "no importer is installed for roads/osm",
    );
    const path = join(directory, "changed.mjs");
    writeFileSync(path, "process.exit(0);");
    await expect(order(runnerOf({ ...probe, path }), "way")).rejects.toThrow(
      "is not the bytes it is listed by",
    );
    await expect(
      runAuxiliary(runnerOf(probe), OSM_OVERPASS_WAYS, { body: Buffer.from("{}") }),
    ).rejects.toThrow("the importer roads/osm does not serve roads/osm-overpass-ways");
    // The index may promise what the file does not hold: its child refuses.
    const auxiliary = ["roads/osm-extract-ways", "roads/osm-overpass-ways"];
    await expect(
      runAuxiliary(runnerOf({ ...probe, auxiliary }), OSM_OVERPASS_WAYS, {
        body: Buffer.from("{}"),
      }),
    ).rejects.toThrow("roads/osm has no roads/osm-overpass-ways");
  });

  it.each([
    ["without its argument", {}],
    ["with one of another type", { on: 5 }],
    ["with an instant without an offset", { on: "2026-12-31T10:00:00" }],
    ["with one it does not take", { on: "2026-12-31T10:00:00Z", station: "1" }],
  ])("is not run %s", async (_what, args) => {
    await expect(
      runAuxiliary(runnerOf(undefined), FINTRAFFIC_FREE_FLOW, {
        body: Buffer.from("{}"),
        arguments: args,
      }),
    ).rejects.toThrow(/the argument \w+ is not one it takes/);
  });
});

describe("the roads importers", { timeout: 60_000 }, () => {
  const read = () => {
    const runner = testImporters();
    runners.push(runner);
    return runner;
  };

  it("read OpenStreetMap from a file as from an answer", async () => {
    const runner = read();
    const way: OsmWay = {
      wayId: 9,
      coords: [
        [4.9, 52],
        [4.95, 52.02],
      ],
      highway: "motorway",
      oneway: true,
      onewayReversed: true,
      ref: "A1",
      maxspeedKph: 120,
    };
    const tags = { highway: "motorway", oneway: "-1", ref: "A1", maxspeed: "120" };
    const geometry = { type: "LineString", coordinates: way.coords };
    const line = `\x1e${JSON.stringify({ type: "Feature", id: "w9", geometry, properties: tags })}\n`;
    const elements = [
      { type: "way", id: 9, tags, geometry: way.coords.map(([lon, lat]) => ({ lon, lat })) },
    ];
    const file = { body: streamed(line), bytes: line.length };
    expect(await runAuxiliary(runner, OSM_EXTRACT_WAYS, file)).toEqual([way]);
    const body = Buffer.from(JSON.stringify({ elements }));
    expect(await runAuxiliary(runner, OSM_OVERPASS_WAYS, { body })).toEqual([way]);
  });

  it("read a station's constants for a day, and the registry they are asked by", async () => {
    const runner = read();
    const sensorConstantValues = [
      { name: "VVAPAAS1", value: 100, validFrom: "10-01", validTo: "04-30" },
      { name: "VVAPAAS1", value: 120, validFrom: "05-01", validTo: "09-30" },
    ];
    const body = Buffer.from(JSON.stringify({ sensorConstantValues }));
    const on = "2026-12-31T00:00:00.000Z";
    expect(await runAuxiliary(runner, FINTRAFFIC_FREE_FLOW, { body, arguments: { on } })).toEqual([
      { direction: "1", freeFlowKph: 100 },
    ]);
    const point = { type: "Point", coordinates: [24.9, 60.2] };
    const features = [{ id: 23001, geometry: point }];
    expect(
      await runAuxiliary(runner, FINTRAFFIC_STATIONS, {
        body: Buffer.from(JSON.stringify({ features })),
      }),
    ).toEqual([{ station: "23001" }]);
    expect(
      await runAuxiliary(runner, AUTOBAHN_INDEX, { body: Buffer.from('{"roads":["A1","A1 "]}') }),
    ).toEqual([{ road: "A1" }]);
  });
});
