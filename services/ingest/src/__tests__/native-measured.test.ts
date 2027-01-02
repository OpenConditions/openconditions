import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { afterAll, describe, expect, it } from "vitest";
import type { InstalledArtifact } from "../importers/artifacts.js";
import { ImporterError, type SizedBody } from "../importers/child-process.js";
import { type Compiled, decode } from "../importers/decode.js";
import { laneLayout } from "../importers/lanes.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { measuredNative, measuredOracle } from "./helpers/importers.js";
import { mutated, pieces, seeded } from "./helpers/xml-mutations.js";

/**
 * The native reader of measured traffic beside the TypeScript one it
 * replaced, each a child of the production runner. Whatever a publisher sends,
 * both must answer alike: the same records, skips and facts, or a refusal at
 * the same stage.
 */

const native = await measuredNative();
const oracle = native === undefined ? undefined : await measuredOracle();

const fixture = (path: string) =>
  readFileSync(
    new URL(`../../../../packages/roads/src/__tests__/fixtures/${path}`, import.meta.url),
  );

const FEEDS = REPO_CATALOG.feeds.filter(({ format }) => format === "datex2-measured");
const facts = { fetchedAt: "2026-12-30T07:25:13.000Z", cadenceSec: 300 };

/** Where the generated documents start; set it to look at others than CI does. */
const FIRST_SEED = Number(process.env["OPENCONDITIONS_TEST_SEED"] ?? 1);

const runners: ImporterRunner[] = [];
function runnerOf(artifact: InstalledArtifact, memoryMb = 1024): ImporterRunner {
  const layout = laneLayout(memoryMb);
  const runner = createImporterRunner({ artifacts: { current: async () => artifact }, layout });
  runners.push(runner);
  return runner;
}
afterAll(() => Promise.all(runners.map((runner) => runner.close())));

type Body = Buffer | (() => AsyncIterable<Buffer>);
interface Poll {
  feed: CatalogFeed;
  document: Body;
  sites?: Body;
  facts?: typeof facts;
}

const sized = (body: Body): SizedBody =>
  Buffer.isBuffer(body) ? { body } : { body: body(), bytes: 0 };

const compile = async (runner: ImporterRunner, feed: CatalogFeed, sites: Body) => {
  const { reference } = await decode(runner, {
    feed,
    mode: "reference",
    facts,
    table: { role: "sites", decoder: feed.endpoints["sites"]!.decoder! },
    document: {
      ...sized(sites),
      gzip: false,
      url: "https://example.org/sites",
    },
  });
  return reference!;
};

const read = async (runner: ImporterRunner, poll: Poll, table?: Compiled) =>
  decode(runner, {
    feed: poll.feed,
    mode: "stream",
    facts: poll.facts ?? facts,
    document: {
      ...sized(poll.document),
      gzip: false,
      url: "https://example.org/measured.xml",
    },
    ...(table
      ? { reference: { sites: { decoder: poll.feed.endpoints["sites"]!.decoder!, table } } }
      : {}),
  });

const LOST = /the importer \S+ (?:exited|was killed|timed out|the message)/;

/** What a poll comes to with one reader, a refusal by its stage. */
async function answer(runner: ImporterRunner, poll: Poll) {
  try {
    const table = poll.sites && (await compile(runner, poll.feed, poll.sites));
    const { output, skipped } = await read(runner, poll, table);
    return { output, skipped };
  } catch (err) {
    // A child that was lost is no refusal of the document.
    if (!(err instanceof ImporterError) || LOST.test(err.message)) throw err;
    return { refused: err.stage, outdated: err.referenceOutdated };
  }
}

describe.skipIf(native === undefined)("the native measured reader", { timeout: 60_000 }, () => {
  const [ours, theirs] =
    native && oracle ? [runnerOf(native), runnerOf(oracle)] : ([] as unknown as ImporterRunner[]);
  const both = async (poll: Poll) => {
    const [mine, reference] = await Promise.all([answer(ours!, poll), answer(theirs!, poll)]);
    expect(mine).toEqual(reference);
    return mine;
  };

  const PAIRS: [name: string, document: Buffer, sites?: Buffer][] = [
    ["v2", fixture("ndw-flow/trafficspeed.xml"), fixture("ndw-flow/measurement_site_table.xml")],
    ["v3", fixture("ndw-flow-v3/measurements.xml"), fixture("ndw-flow-v3/sites.xml")],
    [
      "nested v2",
      fixture("autobahn-bab-datex2/measured.xml"),
      fixture("autobahn-bab-datex2/verortung.xml"),
    ],
    ["inline sites", fixture("datex-measured-data/measured_data.xml")],
  ];

  it("reads every feed's conventions in every dialect as the reference does", async () => {
    expect(FEEDS).toHaveLength(8);
    for (const feed of FEEDS) {
      for (const [name, document, sites] of PAIRS) {
        const table = feed.endpoints["sites"]!.decoder === "datex2-sites" ? sites : undefined;
        const read = await both({ feed, document, ...(table ? { sites: table } : {}) });
        const { output } = read as { output: { observations: unknown[] } };
        if (table || name === "inline sites") {
          expect(output.observations.length, `${feed.id} ${name}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("publishes no speed of a channel whose flow the site table calls one", async () => {
    const feed = FEEDS.find(({ id }) => id === "nl-ndw-flow")!;
    const sites = Buffer.from(
      fixture("ndw-flow-v3/sites.xml").toString().replaceAll(">trafficFlow<", ">trafficSpeed<"),
    );
    const document = fixture("ndw-flow-v3/measurements.xml");
    const { output } = (await both({ feed, document, sites })) as unknown as {
      output: { observations: { property: string; result: { value: number } }[] };
    };
    const speeds = output.observations.filter(({ property }) => property === "traffic.speed");
    expect(speeds.length).toBeGreaterThan(0);
    expect(Math.max(...speeds.map(({ result }) => result.value))).toBeLessThan(250);
  });

  it("asks for the site table again when a site is not in it as the document has it", async () => {
    const feed = FEEDS.find(({ id }) => id === "nl-ndw-flow")!;
    const sites = fixture("ndw-flow-v3/sites.xml");
    const document = fixture("ndw-flow-v3/measurements.xml").toString();
    const [reference, id, version] =
      /<[^<>]*measurementSiteReference [^<>]*id="([^"]+)" version="([^"]+)"[^<>]*>/.exec(document)!;
    const told = async (poll: Omit<Poll, "feed">) => {
      const read = (await both({ feed, ...poll })) as unknown as {
        output: { referenceOutdated?: string[] };
        skipped: Record<string, number>;
      };
      return [read.output.referenceOutdated, read.skipped["no_geometry"]];
    };
    const edited = (by: (reference: string) => string) =>
      Buffer.from(document.replace(reference!, by));
    expect(await told({ document: Buffer.from(document), sites })).toEqual([undefined, undefined]);
    const revised = edited((r) => r.replace(`version="${version}"`, 'version="0"'));
    expect(await told({ document: revised, sites })).toEqual([["sites"], 1]);
    const added = edited((r) => r.replace(id!, "NEW"));
    expect(await told({ document: added, sites })).toEqual([["sites"], 1]);
    // Without a table there is none to be outdated.
    expect((await told({ document: added }))[0]).toBeUndefined();
  });

  it("places a site read by its point in the table and by a line of its own by the line", async () => {
    const feed = FEEDS.find(({ id }) => id === "nl-ndw-flow")!;
    const document = fixture("ndw-flow-v3/measurements.xml").toString();
    const [site, name] = /<([\w:]*siteMeasurements)>.*?<\/\1>/s.exec(document)!;
    const lined = site!.replace(`</${name}>`, `<posList>52.3 5 52.4 5.1</posList>$&`);
    for (const twice of [site! + lined, lined + site!]) {
      const { output } = (await both({
        feed,
        document: Buffer.from(document.replace(site!, () => twice)),
        sites: fixture("ndw-flow-v3/sites.xml"),
      })) as unknown as { output: { features: { location: { geometry: unknown } }[] } };
      expect(output.features[0]!.location.geometry).toEqual({
        type: "LineString",
        coordinates: [
          [5, 52.3],
          [5.1, 52.4],
        ],
      });
    }
  });

  it("places French stations from their Lambert-93 register", async () => {
    const header =
      "code_pme;source;source_2;code_insee_commune;axe;pr_debut;abscisse_debut;pr_fin;abscisse_fin;sens_gestionnaire;sens_cardinal;sens_migratoire;sens_giratoire;longueur;nb_voies;x_deb;y_deb;x_fin;y_fin;code_traficolor";
    const random = seeded(7);
    const rows = Array.from({ length: 400 }, (_, i) => {
      const at = () => [100_000 + random() * 1_100_000, 6_050_000 + random() * 1_050_000];
      const cells = [...at(), ...at()].map((n) => n.toFixed(Math.floor(random() * 4)));
      return `S${i}.h1;DIRNO;2;A28;76PR91D;800;76PR94D;840;1;N_S;Y;;3035;${i % 5};${cells.join(";")};RO76`;
    });
    rows.push("NOGEO.h1;DIRN;;;;0;;;;;;;0;0;;;;;", ";x;1;1;1;1;1", "S1.h1;a;3;0x10;1e5;2;2;x");
    const measured = Array.from(
      { length: 402 },
      (_, i) =>
        `<siteMeasurements><measurementSiteReference id="S${i}.h1"/><measurementTimeDefault>2026-12-30T08:24:00+01:00</measurementTimeDefault><measuredValue><basicData><vehicleFlow><vehicleFlowRate>${i}</vehicleFlowRate></vehicleFlow></basicData></measuredValue></siteMeasurements>`,
    ).join("");
    const feed = FEEDS.find((f) => f.endpoints["sites"]!.decoder === "france-comptage-csv")!;
    const document = Buffer.from(`<d2LogicalModel>${measured}</d2LogicalModel>`);
    for (const end of ["\n", "\r\n"]) {
      const sites = Buffer.from([header, ...rows].join(end));
      const read = await both({ feed, document, sites });
      expect((read as { skipped: unknown }).skipped).toEqual({ no_geometry: 2 });
    }
  });

  it("answers alike where the poll, the feed and repeated sites are at their edges", async () => {
    const site = (id: string, inner: string) =>
      `<siteMeasurements><measurementSiteReference${id && ` id="${id}"`}/>${inner}</siteMeasurements>`;
    const speed = (index: number, kph: string, extra = "") =>
      `<measuredValue index="${index}"><averageVehicleSpeed${extra}><speed>${kph}</speed></averageVehicleSpeed></measuredValue>`;
    const at = (time: string) => `<measurementTimeDefault>${time}</measurementTimeDefault>`;
    const line = (shift: number) => `<posList>52.${shift} 5 53 6</posList>`;
    const early = at("2026-12-30T07:20:00Z");
    const documents = [
      // One site twice: two lines, one feature, and the later of equal readings.
      site("a", early + line(1) + speed(1, "10")) + site("a", early + line(2) + speed(1, "20")),
      site("a", early + line(1) + speed(1, "10") + speed(2, "11")) +
        site("b", early + line(1) + speed(1, "9")) +
        site("a", early + line(1) + speed(1, "20") + speed(3, "12")),
      site("a", line(1) + "<trafficStatus>queuing</trafficStatus>").repeat(2),
      // A site without an id is named by its place, which another may have as its own.
      site("", early + line(1) + speed(1, "10")) + site("site-1", early + line(3) + speed(1, "8")),
      // The class a reference is of names no site; its text may.
      site("", early + line(1) + speed(1, "10")).replace("Reference", '$& targetClass="Record"'),
      site("", early + line(1) + speed(1, "10")).replace(
        "Reference/>",
        'Reference targetClass="Record">b</measurementSiteReference>',
      ),
      site("x".repeat(600), early + line(1) + speed(1, "10") + speed(2, "10")),
      site("a#b%&#10;c", early + line(1) + speed(1, "10") + speed(2, "10")),
      // A period no instant can end.
      site(
        "a",
        `${early}${line(1)}<measuredValue index="1"><measurementOrCalculationPeriod>1e300</measurementOrCalculationPeriod><vehicleFlow>3</vehicleFlow></measuredValue>`,
      ),
      site("a", early + line(1) + speed(1, "0", ' numberOfInputValuesUsed="Infinity"')),
      // A free flow no road has takes the level of service worked out from it along.
      ...["249.9", "250", "1e20"].map((kph) =>
        site(
          "a",
          `${early}${line(1)}${speed(1, "50")}<freeFlowSpeed><speed>${kph}</speed></freeFlowSpeed>`,
        ),
      ),
      site("a", at("9999-12-31T23:59:59Z") + line(1) + "<trafficStatus>blocked</trafficStatus>"),
      "",
    ].map((sites) => `<d2LogicalModel>${sites}</d2LogicalModel>`);
    const [feed] = FEEDS;
    const odd = {
      ...feed!,
      attribution: '© {year} "Verkehr" {year}',
      country: "GB",
      accessMode: undefined,
      licenseUrl: "",
      laneNumbering: undefined,
      measurementTimePosition: "middle",
    } as unknown as CatalogFeed;
    for (const document of [...documents, "", "<html/>", "not xml", documents[0]!.slice(0, -5)]) {
      for (const feed of [FEEDS[0]!, odd]) {
        for (const fetchedAt of ["2026-12-31T23:59:59.999Z", "2027-01-01T00:30:00+01:00"]) {
          const poll = { feed, document: Buffer.from(document) };
          await both({ ...poll, facts: { fetchedAt, cadenceSec: 77 } });
        }
      }
    }
  });

  it.each(Array.from({ length: 16 }, (_, i) => FIRST_SEED + i))(
    "answers alike to whatever a document may hold, wherever it is split (seed %i)",
    async (seed) => {
      const random = seeded(seed);
      const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
      const outcomes = { read: 0, refused: 0 };
      for (let round = 0; round < 60; round++) {
        const [, document, sites] = pick(PAIRS);
        const feed = pick(FEEDS.filter((f) => f.endpoints["sites"]!.decoder === "datex2-sites"));
        const body = random() < 0.8 ? mutated(document.toString(), random) : document;
        const table = sites && (random() < 0.5 ? mutated(sites.toString(), random) : sites);
        const [split, most] = [seed * 1000 + round, pick([1, 7, 100, 65_536])];
        const poll: Poll = {
          feed,
          document: () => pieces(body, most, seeded(split)),
          ...(table ? { sites: () => pieces(table, most, seeded(split + 1)) } : {}),
        };
        try {
          const result = await both(poll);
          outcomes["refused" in result ? "refused" : "read"]++;
        } catch (err) {
          const text = `feed ${feed.id}, round ${round}, pieces of up to ${most}\n${body}\n${table ?? ""}`;
          throw new Error(`${(err as Error).message}\n${text.slice(0, 40_000)}`);
        }
      }
      // Both kinds have to occur for the comparison to say anything.
      expect(Math.min(outcomes.read, outcomes.refused)).toBeGreaterThan(5);
    },
  );
});

describe.skipIf(native === undefined)("a native child", { timeout: 60_000 }, () => {
  const document = fixture("datex-measured-data/measured_data.xml");
  const poll = (runner: ImporterRunner, body: Buffer = document) =>
    read(runner, { feed: FEEDS[0]!, document: body });
  /** The artifact's process as the host starts it, but for what a test changes. */
  const start = (env: NodeJS.ProcessEnv, extra: "pipe"[] = [], memory = 2 ** 28) =>
    spawn(native!.path, [String(memory)], {
      env,
      cwd: "/",
      stdio: ["pipe", "pipe", "pipe", ...extra],
    });

  it("runs under what the kernel says contains it", async () => {
    const runner = runnerOf(native!);
    const { output } = await poll(runner);
    expect(output.observations.length).toBeGreaterThan(0);
    const { pid } = runner.children().stream[0]!;
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    expect(status).toMatch(/^NoNewPrivs:\s+1$/m);
    const filters = (of: string) => Number(/^Seccomp_filters:\s+(\d+)$/m.exec(of)![1]);
    expect(filters(status)).toBe(filters(readFileSync("/proc/self/status", "utf8")) + 1);
    expect(status).toMatch(/^Threads:\s+1$/m);
    const limits = readFileSync(`/proc/${pid}/limits`, "utf8");
    const memory = laneLayout(1024).stream.heapMb * 1024 * 1024;
    expect(limits).toMatch(new RegExp(`^Max address space\\s+${memory}\\s+${memory} `, "m"));
    for (const [name, most] of [
      ["processes", 0],
      ["open files", 3],
      ["file size", 0],
      ["core file size", 0],
    ]) {
      expect(limits).toMatch(new RegExp(`^Max ${name}\\s+${most}\\s+${most} `, "m"));
    }
  });

  it("closes a descriptor it was handed and refuses an environment", async () => {
    const child = start({}, ["pipe"]);
    const handed = child.stdio[3] as unknown as NodeJS.ReadableStream;
    // It ends while the child still waits for its handshake.
    expect(await text(handed)).toBe("");
    expect(child.exitCode).toBeNull();
    child.stdin.end();
    expect(await once(child, "exit")).toEqual([0, null]);

    const given = start({ TOKEN: "secret" });
    const [said, [code]] = await Promise.all([text(given.stderr), once(given, "exit")]);
    expect([code, said]).toEqual([
      1,
      "cannot be contained: the environment is not empty: it has TOKEN\n",
    ]);
  });

  it("is refused before any poll when it is not contained as it says", async () => {
    const directory = mkdtempSync(join(tmpdir(), "native-measured-"));
    try {
      const claim = { noNewPrivileges: true, seccomp: true, landlock: 6 };
      for (const [containment, reason] of [
        [claim, /runs without the containment it names/],
        [undefined, /does not say what contains it/],
      ] as const) {
        const path = join(directory, `liar-${containment ? "claims" : "silent"}`);
        // Answers the handshake with the digest it was asked for, as a real child would.
        writeFileSync(
          path,
          `#!${process.execPath}
let held = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  held = Buffer.concat([held, chunk]);
  if (held.length < 5 || held.length < 5 + held.readUInt32BE(0)) return;
  const { artifact } = JSON.parse(held.subarray(5, 5 + held.readUInt32BE(0)));
  const ready = Buffer.from(JSON.stringify({ type: "ready", protocol: 1, artifact,
    capabilities: [], slots: [], containment: ${JSON.stringify(containment)} }));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(ready.length, 0);
  header.writeUInt8(1, 4);
  process.stdout.write(Buffer.concat([header, ready]));
  held = Buffer.alloc(0);
});
`,
          { mode: 0o755 },
        );
        const bytes = readFileSync(path);
        const digest = createHash("sha256").update(bytes).digest("hex");
        const runner = runnerOf({ ...native!, path, digest, bytes: bytes.length });
        await expect(runner.artifact(native!.family)).rejects.toThrow(reason);
        await expect(poll(runner)).rejects.toThrow(reason);
        expect(runner.children().stream).toEqual([]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("says why it cannot be contained", async () => {
    const layout = laneLayout(1024);
    const runner = createImporterRunner({
      artifacts: { current: async () => native! },
      // No process fits this, so the kernel refuses the reader its first allocation or its start.
      layout: { ...layout, small: { ...layout.small, heapMb: 0 } },
    });
    runners.push(runner);
    await expect(runner.artifact(native!.family)).rejects.toThrow(
      /the importer roads\/datex2-measured (?:exited|was killed)/,
    );
  });

  it("is replaced when it outgrows its memory or is killed, and nothing of its answer is kept", async () => {
    const layout = laneLayout(1024);
    const runner = createImporterRunner({
      artifacts: { current: async () => native! },
      layout: { ...layout, stream: { ...layout.stream, heapMb: 24 } },
    });
    runners.push(runner);
    const expected = await poll(runner);
    const first = runner.children().stream[0]!.pid!;
    const huge = document.toString().replace("NL-MS-001", "x".repeat(48 * 1024 * 1024));
    await expect(poll(runner, Buffer.from(huge))).rejects.toThrow(/was killed by SIG/);
    expect((await poll(runner)).output).toEqual(expected.output);
    const second = runner.children().stream[0]!.pid!;
    expect(second).not.toBe(first);
    process.kill(second, "SIGKILL");
    await expect.poll(() => runner.children().stream).toEqual([]);
    expect((await poll(runner)).output).toEqual(expected.output);
  });
});
