import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { NATIVE_PLATFORMS, type ServedSlot } from "@openconditions/importer-contract";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { entryOf, writeArtifact } from "../../tools/build-importers.js";
import { heapBytes } from "../heap.js";
import {
  type ArtifactSource,
  HOST_PLATFORM,
  type InstalledArtifact,
  releaseArtifacts,
} from "../importers/artifacts.js";
import { ImporterChild, ImporterError } from "../importers/child-process.js";
import { confine, nodeUnfit, unfiltered } from "../importers/confine.js";
import { decode, factsFor, limitsOf } from "../importers/decode.js";
import {
  importerMemoryMb,
  isLarge,
  LARGE_BYTES,
  laneLayout,
  laneOf,
  layoutMb,
  withinHeap,
} from "../importers/lanes.js";
import { SLOTS } from "../importers/registry.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { WorkTurn } from "../importers/work-turn.js";
import { plainPayloads } from "../pipeline/facts.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { readCompiled, testImporters } from "./helpers/importers.js";

const fixture = (path: string) =>
  readFileSync(new URL(`../../../../packages/${path}`, import.meta.url));

const facts = { fetchedAt: "2026-10-13T20:00:00.000Z", cadenceSec: 300 };
const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const SLOTS_OF_PROBE: ServedSlot[] = [
  { slot: "fuel/minetur", modes: ["full", "reference"], decoders: ["table"], plan: false },
  { slot: "fuel/prix-carburants", modes: ["full"], decoders: [], plan: false },
];

let directory: string;
let probe: InstalledArtifact;
let rogue: InstalledArtifact;
const runners: ImporterRunner[] = [];

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "importer-runner-"));
  probe = await writeArtifact({
    family: "fuel/registers",
    entry: entryOf(source("./importers/probe-importer.ts")),
    directory,
    name: () => "probe.mjs",
    slots: SLOTS_OF_PROBE,
  });
  // Built without the checks: it is what they keep out.
  const path = join(directory, "rogue.mjs");
  await build({
    entryPoints: [source("./importers/rogue-child.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: path,
    logLevel: "error",
  });
  const bytes = readFileSync(path);
  rogue = {
    ...probe,
    file: "rogue.mjs",
    path,
    bytes: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}, 60_000);

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** A runner over the given artifacts, by family. */
function runnerOf(
  artifacts: Record<string, InstalledArtifact> | ArtifactSource,
  opts: Omit<Parameters<typeof createImporterRunner>[0], "artifacts"> = {},
): ImporterRunner {
  const from: ArtifactSource =
    typeof (artifacts as ArtifactSource).current === "function"
      ? (artifacts as ArtifactSource)
      : {
          current: async (family) => {
            const artifact = (artifacts as Record<string, InstalledArtifact>)[family];
            if (artifact === undefined) throw new Error(`no importer is installed for ${family}`);
            return artifact;
          },
        };
  const runner = createImporterRunner({ artifacts: from, ...opts });
  runners.push(runner);
  return runner;
}

const fuel = () => repoFeed("es-minetur-fuel");
/** Has the probe obey an order, and says which process did and how often it has served. */
const order = async (
  runner: ImporterRunner,
  what: object,
  over: { signal?: AbortSignal; interactive?: boolean; gzipped?: boolean } = {},
) => {
  const { gzipped = false, ...rest } = over;
  const body = Buffer.from(JSON.stringify(what));
  const result = await decode(runner, {
    feed: fuel(),
    mode: "full",
    facts,
    payloads: {
      main: [{ data: gzipped ? gzipSync(body) : body, gzipped, bytes: body.length }],
    },
    ...rest,
  });
  const last = result.output.features.at(-1) as { served: number; pid: number };
  return { ...result, served: last.served, pid: last.pid };
};

// Every case starts at least one process of its own.
describe("a reader in its child", { timeout: 60_000 }, () => {
  it("is reused for its family's next decode, and keeps nothing of the last one's skips", async () => {
    const runner = runnerOf({ "fuel/registers": probe });
    const first = await order(runner, { do: "skip", count: 3 });
    expect(first.skipped).toEqual({ malformed: 3 });
    const second = await order(runner, { do: "nothing" });
    expect(second).toMatchObject({ pid: first.pid, served: 2, skipped: {} });
  });

  it("refuses a payload without losing its child, its skips or its next answer", async () => {
    const runner = runnerOf({ "fuel/registers": probe });
    const { pid } = await order(runner, { do: "nothing" });
    const refused = order(runner, {
      do: "refuse",
      text: "no list at https://example.org/a?key=s3cret",
    });
    await expect(refused).rejects.toBeInstanceOf(ImporterError);
    await expect(refused).rejects.toMatchObject({
      stage: "decode",
      message: expect.not.stringContaining("s3cret"),
    });
    expect(await order(runner, { do: "nothing" })).toMatchObject({ pid, skipped: {} });
  });

  it("hands back records in batches of any number, and members they share as one object", async () => {
    const runner = runnerOf({ "fuel/registers": probe });
    const { output } = await order(runner, { do: "records", count: 20_000 });
    expect(output.features).toHaveLength(20_001);
    expect(output.features.slice(0, 20_000).map((f) => f["id"])).toEqual(
      Array.from({ length: 20_000 }, (_, i) => `s${i}`),
    );
    const { output: alike } = await order(runner, { do: "shared" });
    const [a, b, c] = alike.features;
    expect(a).toMatchObject({ id: "s0", location: { geometry: { coordinates: [1, 2] } } });
    expect(b?.["location"]).toBe(a?.["location"]);
    expect(c?.["location"]).toBe(a?.["location"]);
  });

  it("refuses a record no frame can carry, after others were sent, and keeps its child", async () => {
    const runner = runnerOf({ "fuel/registers": probe }, { timeoutMs: 10_000 });
    const { pid } = await order(runner, { do: "nothing" });
    await expect(order(runner, { do: "giant" })).rejects.toMatchObject({
      stage: "decode",
      message: expect.stringMatching(/a frame of \d+ bytes exceeds/),
    });
    expect(await order(runner, { do: "nothing" })).toMatchObject({ pid });
  });

  it("logs to the service, scrubbed and up to a limit, never into the protocol", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const runner = runnerOf({ "fuel/registers": probe });
      await order(runner, { do: "log", text: "read https://example.org/a?token=s3cret" });
      await order(runner, { do: "log", count: 5000, text: "y".repeat(100) });
      await vi.waitFor(() =>
        expect(warn.mock.calls.flat().join("\n")).toContain("further output dropped"),
      );
      const logged = warn.mock.calls.flat().join("\n");
      expect(logged).toContain("[importer] fuel/registers: read https://example.org/a");
      expect(logged).not.toContain("s3cret");
      expect(logged.length).toBeLessThan(200_000);
    } finally {
      warn.mockRestore();
    }
  });

  it("tells a body it cannot read from one it can make nothing of", async () => {
    const runner = testImporters();
    runners.push(runner);
    const feed = repoFeed("nl-ndw-events");
    const read = (data: Buffer, gzipped: boolean) =>
      decode(runner, {
        feed,
        mode: "full",
        facts,
        payloads: { main: [{ data, gzipped, bytes: data.length }] },
      });
    await expect(read(Buffer.from("not gzip"), true)).rejects.toMatchObject({ stage: "input" });
    // The snapshot contract is checked before anything is decoded.
    await expect(read(Buffer.from("<html/>"), false)).rejects.toMatchObject({ stage: "input" });
    await expect(
      decode(runner, {
        feed: { ...feed, format: "no-such-format" },
        mode: "full",
        facts,
      }),
    ).rejects.toThrow(/no-such-format/);
  });

  it("stops inflating a body that expands past its limit", async () => {
    const runner = runnerOf({ "fuel/registers": probe });
    vi.stubEnv("OPENCONDITIONS_MAX_FEED_BYTES", String(8 * 1024 * 1024));
    try {
      const bomb = gzipSync(Buffer.alloc(200 * 1024 * 1024));
      expect(bomb.length).toBeLessThan(1024 * 1024);
      await expect(
        decode(runner, {
          feed: fuel(),
          mode: "full",
          facts,
          payloads: { main: [{ data: bomb, gzipped: true, bytes: 100 }] },
        }),
      ).rejects.toMatchObject({ stage: "input" });
      const real = testImporters();
      runners.push(real);
      const streamed = decode(real, {
        feed: repoFeed("nl-ndw-flow"),
        mode: "reference",
        facts,
        table: { role: "sites", decoder: "datex2-sites" },
        document: { body: bomb, gzip: true, url: "https://example.org/x" },
      });
      await expect(streamed).rejects.toMatchObject({ stage: "input" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps nothing of an answer its caller is done with", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const runner = runnerOf({ "fuel/registers": probe });
    const answer = async () =>
      new WeakRef((await order(runner, { do: "records", count: 10 })).output);
    const output = await answer();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    expect(output.deref()).toBeUndefined();
  });
});

describe("a child that fails", { timeout: 60_000 }, () => {
  it.each([
    ["ends on the way", { do: "die" }, /was killed by SIGABRT/],
    ["outgrows its heap", { do: "exhaust" }, /heap out of memory/],
  ])(
    "%s takes its invocation with it, and the next one starts afresh",
    async (_what, what, message) => {
      const runner = runnerOf(
        { "fuel/registers": probe },
        { layout: { ...laneLayout(2048), small: { children: 1, active: 1, heapMb: 64 } } },
      );
      const { pid } = await order(runner, { do: "nothing" });
      await expect(order(runner, what)).rejects.toMatchObject({
        stage: "decode",
        message: expect.stringMatching(message),
      });
      const next = await order(runner, { do: "nothing" });
      expect(next.served).toBe(1);
      expect(next.pid).not.toBe(pid);
    },
  );

  it("is ended when it hangs past its time, and frees its lane", async () => {
    const runner = runnerOf(
      { "fuel/registers": probe },
      {
        timeoutMs: 1500,
        layout: { ...laneLayout(2048), small: { children: 1, active: 1, heapMb: 96 } },
      },
    );
    const hung = order(runner, { do: "hang" });
    const behind = order(runner, { do: "nothing" });
    await expect(hung).rejects.toMatchObject({ message: expect.stringMatching(/timed out/) });
    expect(await behind).toMatchObject({ served: 1 });
  });

  it("is ended when its poll is cancelled, under way or still waiting", async () => {
    const runner = runnerOf(
      { "fuel/registers": probe },
      { layout: { ...laneLayout(2048), small: { children: 1, active: 1, heapMb: 96 } } },
    );
    await order(runner, { do: "nothing" });
    const [child] = runner.children().small;
    const stop = new AbortController();
    const running = order(runner, { do: "hang" }, { signal: stop.signal });
    const waiting = order(runner, { do: "nothing" }, { signal: stop.signal });
    setTimeout(() => stop.abort(new Error("the poll was cancelled")), 200);
    const cancelled = { status: "rejected", reason: new Error("the poll was cancelled") };
    expect(await Promise.allSettled([running, waiting])).toEqual([cancelled, cancelled]);
    expect(() => process.kill(child?.pid as number, 0)).toThrow(/ESRCH/);
    expect(await order(runner, { do: "nothing" })).toMatchObject({ served: 1 });
  });

  it.each([
    ["truncated", /ended inside|exited/],
    ["missing-terminal", /exited/],
    ["oversized", /exceeds/],
    ["duplicated", /result 0 where 1 was due/],
    ["reordered", /result 1 where 0 was due/],
    ["wrong-invocation", /of invocation another/],
    ["miscounted", /1 features arrived of 5/],
    ["garbage", /frame/],
  ])("that sends a %s answer is ended with nothing of it kept", async (breach, message) => {
    const runner = runnerOf({ "fuel/registers": rogue });
    await expect(
      decode(runner, {
        feed: { ...fuel(), region: breach },
        mode: "full",
        facts: { ...facts },
      }),
    ).rejects.toMatchObject({ stage: "decode", message: expect.stringMatching(message) });
    expect(runner.children().small).toEqual([]);
  });

  it.each([
    ["two-results", /after the invocation ended/],
    ["trailing", /after the invocation ended/],
    ["split-result", /after the invocation ended/],
    ["trailing-header", /no invocation asked for/],
    ["unasked-settled", /settled before it was asked to/],
    ["never-settles", /timed out/],
  ])("that goes on after its result (%s) gives none", async (breach, message) => {
    const runner = runnerOf({ "fuel/registers": rogue }, { timeoutMs: 1500 });
    await expect(
      decode(runner, { feed: { ...fuel(), region: breach }, mode: "full", facts }),
    ).rejects.toMatchObject({ stage: "decode", message: expect.stringMatching(message) });
    expect(runner.children().small).toEqual([]);
  });

  it("that says anything between two invocations is not used for the next", async () => {
    const runner = runnerOf({ "fuel/registers": rogue });
    await decode(runner, { feed: { ...fuel(), region: "late-bytes" }, mode: "full", facts });
    await vi.waitFor(() => expect(runner.children().small).toEqual([]));
  });

  /** A body of which one part comes and the rest does as `after` says. */
  async function* broken(after: () => Promise<unknown>): AsyncGenerator<Buffer> {
    yield Buffer.from("<part");
    await after();
  }
  const streamOf = (
    region: string,
    body: AsyncIterable<Buffer>,
  ): Parameters<ImporterRunner["run"]> => [
    rogue,
    {
      lane: "stream",
      bytes: 1,
      invoke: {
        type: "invoke",
        slot: "fuel/minetur",
        operation: "decode",
        mode: "stream",
        roles: ["main"],
        feed: { id: "x", region },
        facts,
        inputs: [{ role: "main", use: "payload", encoding: "identity", delivery: "stream" }],
        limits: limitsOf({}),
      },
      bodies: [body],
      classes: new Set(["features"]),
    },
  ];

  it("that gives its result before its input has come whole gives none", async () => {
    const runner = runnerOf({ "fuel/registers": rogue });
    let fail = (_: Error) => {};
    const body = broken(() => new Promise((_, reject) => (fail = reject)));
    const run = runner.run(...streamOf("early-result", body));
    await expect(run).rejects.toThrow(/a result before input 0 was sent whole/);
    fail(new Error("the publisher broke off"));
    // The body that was held when the result came had not been sent either.
    await expect(
      decode(runner, {
        feed: { ...fuel(), region: "early-result" },
        mode: "full",
        facts,
        payloads: plainPayloads({ main: [Buffer.alloc(64 * 1024 * 1024)] }),
      }),
    ).rejects.toThrow(/a result before input 0 was sent whole/);
  });

  it("that refuses a body still on its way is sent no more of it, and is used again", async () => {
    const runner = runnerOf({ "fuel/registers": rogue });
    let released = false;
    const stalled = async function* () {
      try {
        for (let i = 0; i < 4; i++) yield Buffer.alloc(1024 * 1024);
        yield* broken(() => new Promise((resolve) => setTimeout(resolve, 400)));
      } finally {
        released = true;
      }
    };
    const refused = runner.run(...streamOf("refuses-early", stalled()));
    await expect(refused).rejects.toMatchObject({ stage: "decode", message: "seen enough" });
    const [child] = runner.children().stream;
    await expect(runner.run(...streamOf("refuses-early", stalled()))).rejects.toMatchObject({
      message: "seen enough",
    });
    expect(runner.children().stream).toEqual([child]);
    await vi.waitFor(() => expect(released).toBe(true));
  });

  it("may read its own file and reach nothing else", async () => {
    const runner = runnerOf({ "fuel/registers": rogue });
    vi.stubEnv("OPENCONDITIONS_SECRETS_KEY", "s3cret");
    try {
      const { output } = await decode(runner, {
        feed: { ...fuel(), region: "reach" },
        mode: "full",
        facts,
      });
      const denied = "ERR_ACCESS_DENIED";
      expect(output.features[0]?.["reached"]).toEqual({
        env: ["TZ"],
        fetch: "undefined",
        read: denied,
        write: denied,
        spawn: denied,
        worker: denied,
        net: denied,
        signal: ["undefined", "undefined", "undefined", "undefined"],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("starts the verified reader if the cache name changes just before spawn", async () => {
  const path = join(directory, "to-launch.mjs");
  writeFileSync(path, readFileSync(probe.path));
  const beforeSpawn = vi.fn(() => {
    rmSync(path);
    writeFileSync(path, readFileSync(rogue.path));
  });
  const child = await ImporterChild.start(
    { ...probe, path },
    { heapMb: 96, log: () => {}, beforeSpawn },
  );
  try {
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(child.served).toEqual(probe.slots);
  } finally {
    await child.kill();
  }
});

describe("a reader on Linux", { timeout: 60_000 }, () => {
  it.skipIf(HOST_PLATFORM === undefined)(
    "is held by the kernel as well, once that is built",
    async () => {
      if (process.env["OPENCONDITIONS_NATIVE_IMPORTERS"] === "required") {
        expect(await confine()).toBeDefined();
      }
      const child = await ImporterChild.start(probe, { heapMb: 96, log: () => {} });
      try {
        const status = readFileSync(`/proc/${child.pid}/status`, "utf8");
        if (await confine()) expect(status).toMatch(/^NoNewPrivs:\t1$/m);
        // It is Node by now, whatever started it.
        expect(readFileSync(`/proc/${child.pid}/cmdline`, "utf8")).toMatch(/^[^\0]*node/);
      } finally {
        await child.kill();
      }
    },
  );
});

describe("what the kernel says of a reader", () => {
  const status = (fields: Record<string, number>) =>
    Object.entries({ Uid: 1001, ...fields })
      .map(([name, value]) => `${name}:\t${value}\n`)
      .join("");
  const host = status({ NoNewPrivs: 0, Seccomp: 2, Seccomp_filters: 1 });

  it("has to be one filter more than the service is under, and no way to gain a privilege", () => {
    const reader = { NoNewPrivs: 1, Seccomp: 2, Seccomp_filters: 2 };
    expect(unfiltered(status(reader), host)).toBeUndefined();
    for (const less of [{ NoNewPrivs: 0 }, { Seccomp_filters: 1 }, { Seccomp_filters: 0 }]) {
      expect(unfiltered(status({ ...reader, ...less }), host)).toBe(
        "runs without the containment it names",
      );
    }
  });

  it("is nothing before Linux 5.9, which is refused as such", () => {
    // Docker's own filter is on both, so the mode alone proves nothing of the reader's.
    const old = status({ NoNewPrivs: 1, Seccomp: 2 });
    expect(unfiltered(old, status({ NoNewPrivs: 0, Seccomp: 2 }))).toMatch(
      /importers need Linux 5\.9 or later/,
    );
  });
});

describe("a runtime that cannot keep a reader from the network", () => {
  it("is refused before a publisher is asked, and says what it takes", async () => {
    const flags = vi.spyOn(process, "allowedNodeEnvironmentFlags", "get");
    flags.mockReturnValue(new Set(["--permission"]));
    try {
      const runner = runnerOf({ "fuel/registers": probe });
      const needs = `importers need Node.js 25 or later: ${process.version} cannot keep them`;
      await expect(runner.artifact("fuel/registers")).rejects.toThrow(needs);
      await expect(order(runner, { do: "nothing" })).rejects.toThrow(needs);
      await expect(ImporterChild.start(probe, { heapMb: 96, log: () => {} })).rejects.toThrow(
        needs,
      );
      expect(runner.children().small).toEqual([]);
    } finally {
      flags.mockRestore();
    }
  });

  it("is told apart by the flag Node has for it, not by its version", () => {
    expect(nodeUnfit(new Set(["--allow-net"]), "v24.0.0")).toBeUndefined();
    expect(nodeUnfit(new Set(), "v26.0.0")).toMatch(/v26\.0\.0 cannot keep them/);
    expect(nodeUnfit()).toBeUndefined();
    const needed = /importers need Node\.js (\d+)/.exec(nodeUnfit(new Set())!)![1];
    for (const path of ["../../package.json", "../../../../package.json"]) {
      const { engines } = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
      expect(engines.node, path).toBe(`>=${needed}`);
    }
  });
});

describe("the lanes", { timeout: 60_000 }, () => {
  it("retire an idle child, and the next decode starts another", async () => {
    const runner = runnerOf({ "fuel/registers": probe }, { idleMs: 100 });
    const { pid } = await order(runner, { do: "nothing" });
    expect(runner.children().small).toEqual([{ family: "fuel/registers", pid }]);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
    expect(runner.children().small).toEqual([]);
    expect(await order(runner, { do: "nothing" })).toMatchObject({ served: 1 });
  });

  it("run small jobs side by side up to their number, and keep no more children than fit", async () => {
    const small = { children: 2, active: 2, heapMb: 96 };
    const runner = runnerOf(
      { "fuel/registers": probe },
      { layout: { ...laneLayout(2048), small } },
    );
    const answers = await Promise.all(
      Array.from({ length: 6 }, () => order(runner, { do: "records", count: 2000 })),
    );
    expect(new Set(answers.map(({ pid }) => pid)).size).toBe(2);
    expect(runner.children().small).toHaveLength(2);
  });

  it("let someone waiting for an answer pass the polls of their lane", async () => {
    const runner = runnerOf(
      { "fuel/registers": probe },
      { layout: { ...laneLayout(2048), small: { children: 1, active: 1, heapMb: 96 } } },
    );
    const finished: string[] = [];
    const job = (name: string, interactive = false) =>
      order(runner, { do: "records", count: 2000 }, { interactive }).then(() =>
        finished.push(name),
      );
    await Promise.all([job("poll 1"), job("poll 2"), job("poll 3"), job("read", true)]);
    expect(finished).toEqual(["poll 1", "read", "poll 2", "poll 3"]);
  });

  it("keep a place for someone waiting while polls fill the others", async () => {
    const stop = new AbortController();
    const runner = runnerOf({ "fuel/registers": probe }, { layout: laneLayout(2048) });
    const polls = Array.from({ length: 5 }, () =>
      order(runner, { do: "hang" }, { signal: stop.signal }),
    );
    const settled = Promise.allSettled(polls);
    await vi.waitFor(() => expect(runner.children().small).toHaveLength(2), 10_000);
    expect(await order(runner, { do: "nothing" }, { interactive: true })).toMatchObject({
      served: 1,
    });
    stop.abort(new Error("enough"));
    await settled;
  });

  it("count a trial among the children there may be, and take none of them for longer", async () => {
    // However many trials there are, no more processes run than the budget has heaps for.
    const alive = new Set<object>();
    let most = 0;
    const start = ImporterChild.start.bind(ImporterChild);
    const starting = vi.spyOn(ImporterChild, "start").mockImplementation(async (...args) => {
      const key = {};
      most = Math.max(most, alive.add(key).size);
      const child = await start(...args);
      const kill = child.kill.bind(child);
      child.kill = () => kill().finally(() => alive.delete(key));
      return child;
    });
    try {
      const small = { children: 2, active: 2, reserved: 1, heapMb: 96 };
      const runner = runnerOf(
        { "fuel/registers": probe },
        { layout: { ...laneLayout(2048), small } },
      );
      const stop = new AbortController();
      const hanging = order(runner, { do: "hang" }, { signal: stop.signal });
      hanging.catch(() => {});
      await vi.waitFor(() => expect(runner.children().small).toHaveLength(1), 10_000);
      const trials = await Promise.all([1, 2, 3].map(() => runner.probe(probe)));
      expect(trials.map(({ served }) => served.length > 0)).toEqual([true, true, true]);
      expect(starting).toHaveBeenCalledTimes(4);
      expect(most).toBe(2);
      // The trial's process is gone, and the work beside it goes on.
      expect(alive.size).toBe(1);
      stop.abort(new Error("enough"));
      await expect(hanging).rejects.toThrow();
    } finally {
      starting.mockRestore();
    }
  });

  it("admit large work of any lane one piece at a time, until its turn ends", async () => {
    const small = { children: 2, active: 2, heapMb: 96 };
    const runner = testImporters({ layout: { ...laneLayout(2048), small } });
    runners.push(runner);
    const feed = repoFeed("nl-ndw-charging");
    const empty = (bytes: number, turn?: WorkTurn) =>
      decode(runner, {
        feed,
        mode: "full",
        facts,
        payloads: { main: [{ data: Buffer.from("[]"), gzipped: false, bytes }] },
        ...(turn ? { turn } : {}),
      });
    const log: string[] = [];
    const register = new WorkTurn("a register");
    await empty(20e6, register);
    const next = empty(20e6).then(() => log.push("large"));
    await empty(1000).then(() => log.push("small"));
    expect(log).toEqual(["small"]);
    register.end();
    await next;
    expect(log).toEqual(["small", "large"]);
  });

  it("send a decode that would outgrow a small child to the one of the large lane", async () => {
    const small = { children: 1, active: 1, heapMb: 96 };
    const runner = testImporters({ layout: { ...laneLayout(2048), small } });
    runners.push(runner);
    const feed = repoFeed("nl-ndw-charging");
    const list = (mb: number) => Buffer.from(`[${" ".repeat(mb * 1024 * 1024)}]`);
    await decode(runner, {
      feed,
      mode: "full",
      facts,
      payloads: plainPayloads({ main: [list(5)] }),
    });
    expect(runner.children()).toMatchObject({ large: [], stream: [] });
    await decode(runner, {
      feed,
      mode: "full",
      facts,
      payloads: plainPayloads({ main: [list(7)] }),
    });
    expect(runner.children().large).toHaveLength(1);
  });

  it("keep a slot's own lane but for a job past a small child's heap", () => {
    const layout = laneLayout(3000);
    expect(laneOf("small", 1024, layout)).toBe("small");
    expect(laneOf("small", Number.POSITIVE_INFINITY, layout)).toBe("large");
    expect(laneOf("stream", Number.POSITIVE_INFINITY, layout)).toBe("stream");
    // However large a small child's heap is, the service holds what was decoded as well.
    expect(isLarge(LARGE_BYTES, laneLayout(1_000_000))).toBe(true);
    expect(isLarge(LARGE_BYTES - 1, laneLayout(1_000_000))).toBe(false);
    expect(isLarge(LARGE_BYTES - 1, laneLayout(1000))).toBe(true);
  });

  it("fit every budget that holds them at all, and say what to change where one does not", () => {
    for (let budget = 704; budget < 12_000; budget += 1) {
      const layout = laneLayout(budget);
      const pools = [...new Set(Object.values(layout))];
      const most = pools.reduce((sum, l) => sum + l.children * l.heapMb, 0);
      if (most > budget) throw new Error(`${budget} MB came to ${most}`);
      // A poll has a small child beside the one kept for reads, and large work what it needs.
      expect(layout.small.active - (layout.small.reserved ?? 0)).toBeGreaterThanOrEqual(1);
      expect(layout.small.heapMb).toBeGreaterThanOrEqual(96);
      expect(layout.large.heapMb).toBeGreaterThanOrEqual(512);
      expect(layout.stream.heapMb).toBeGreaterThanOrEqual(256);
    }
    expect(() => laneLayout(512)).toThrow(
      /have 512 MB of memory and need at least 704: set OPENCONDITIONS_IMPORTER_MEMORY_MB to 704 or more, or give the container at least 2012 MB/,
    );
    expect(laneLayout(2048).small).toMatchObject({ children: 4, active: 3 });
  });

  it("serve large work and streams with one child where there is memory for one alone", async () => {
    const layout = laneLayout(800);
    expect(layout.stream).toBe(layout.large);
    expect(layoutMb(layout)).toBeLessThanOrEqual(800);
  });

  it("give every child they may keep a heap that fits the readers' memory together", () => {
    const layout = laneLayout(3000);
    expect(layoutMb(layout)).toBeLessThanOrEqual(3000);
    expect(layout.large).toMatchObject({ children: 1, active: 1 });
    expect(layout.stream).toMatchObject({ children: 1, active: 1 });
    expect(importerMemoryMb({ OPENCONDITIONS_IMPORTER_MEMORY_MB: "900" })).toBe(900);
    expect(importerMemoryMb({ OPENCONDITIONS_IMPORTER_MEMORY_MB: "" })).toBe(importerMemoryMb({}));
    for (const senseless of ["0", "-5", "lots"]) {
      expect(() => importerMemoryMb({ OPENCONDITIONS_IMPORTER_MEMORY_MB: senseless })).toThrow(
        /whole number of MB/,
      );
    }
  });

  it("end their children and refuse whoever still waits when they close", async () => {
    const runner = runnerOf(
      { "fuel/registers": probe },
      { layout: { ...laneLayout(2048), small: { children: 1, active: 1, heapMb: 96 } } },
    );
    const { pid } = await order(runner, { do: "nothing" });
    const running = order(runner, { do: "hang" });
    const waiting = order(runner, { do: "nothing" });
    const settled = Promise.allSettled([running, waiting]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await runner.close();
    expect((await settled).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    await expect(order(runner, { do: "nothing" })).rejects.toThrow(/closed/);
  });
});

describe("compiled tables", { timeout: 60_000 }, () => {
  const routes = fixture("roads/src/__tests__/fixtures/ndw-travel-times/routes.xml");
  const times = fixture("roads/src/__tests__/fixtures/ndw-travel-times/readings.xml");
  const facts = { fetchedAt: "2026-12-29T19:28:37.000Z", cadenceSec: 300 };
  const feed = () => repoFeed("nl-ndw-traveltimes");
  const compile = async (runner: ImporterRunner) => {
    const { reference } = await decode(runner, {
      feed: feed(),
      mode: "reference",
      facts,
      table: { role: "sites", decoder: "datex2-travel-time-routes" },
      document: { body: routes, gzip: false, url: "https://example.org/routes.xml" },
    });
    return reference!;
  };

  it("are sent once, kept decoded by the child, and sent again when it is lost", async () => {
    const runner = testImporters();
    runners.push(runner);
    const table = await compile(runner);
    // A table's bytes count as sent when they are read from the buffer.
    const reads = vi.fn();
    const watched = Object.assign(Buffer.from(table.data), {
      subarray(...args: [number?, number?]) {
        reads();
        return Buffer.prototype.subarray.apply(this, args);
      },
    });
    const poll = () =>
      decode(runner, {
        feed: feed(),
        mode: "stream",
        facts,
        document: { body: times, gzip: false, url: "https://example.org/times.xml" },
        reference: {
          sites: { decoder: "datex2-travel-time-routes", table: { ...table, data: watched } },
        },
      });
    const first = await poll();
    expect(first.output.observations.length).toBeGreaterThan(0);
    expect(reads).toHaveBeenCalledTimes(1);
    expect((await poll()).output).toEqual(first.output);
    expect(reads).toHaveBeenCalledTimes(1);
    process.kill(runner.children().stream[0]!.pid!, "SIGKILL");
    await vi.waitFor(() => expect(runner.children().stream).toEqual([]));
    expect((await poll()).output).toEqual(first.output);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("are refused by any artifact but the one that made them", async () => {
    const runner = testImporters();
    runners.push(runner);
    const table = await compile(runner);
    expect(readCompiled<{ routes: Map<string, unknown> }>(table).routes.size).toBeGreaterThan(0);
    await expect(
      decode(runner, {
        feed: feed(),
        mode: "stream",
        facts,
        document: { body: times, gzip: false, url: "x" },
        reference: {
          sites: {
            decoder: "datex2-travel-time-routes",
            table: { ...table, importer: "0".repeat(64) },
          },
        },
      }),
    ).rejects.toThrow(/replaced during the poll/);
  });
});

describe("a reader with a plan and a state", { timeout: 60_000 }, () => {
  let paging: InstalledArtifact;
  beforeAll(async () => {
    paging = await writeArtifact({
      family: "fuel/registers",
      entry: entryOf(source("./importers/paging-importer.ts")),
      directory,
      name: () => "paging.mjs",
      slots: [
        {
          slot: "fuel/minetur",
          modes: ["full"],
          decoders: [],
          plan: true,
          state: { version: 2, reads: [1, 2] },
        },
      ],
    });
  });
  const limits = {
    inputBytes: 1024,
    decodedBytes: 1024,
    outputBytes: 65_536,
    records: 10,
    artifactBytes: 1024,
  };
  /** One round: the pages answered since the last, what that one carried, and a state. */
  const next = async (
    runner: ImporterRunner,
    pages: string[],
    given: { state?: string; progress?: Buffer } = {},
  ) => {
    const bodies = [
      ...pages.map((page) => ["payload", Buffer.from(page)] as const),
      ...(given.state === undefined ? [] : [["state", Buffer.from(given.state)] as const]),
      ...(given.progress === undefined ? [] : [["progress", given.progress] as const]),
    ];
    const { done, artifacts } = await runner.run(paging, {
      lane: "small",
      bytes: 0,
      invoke: {
        type: "invoke",
        slot: "fuel/minetur",
        operation: "plan",
        feed: { id: "xx-paged" },
        facts,
        inputs: bodies.map(([use, body]) => ({
          role: "main",
          use,
          encoding: "identity",
          delivery: "held",
          digest: createHash("sha256").update(body).digest("hex"),
          bytes: body.length,
        })),
        receipts: pages.map((_, input) => ({
          operation: "page",
          arguments: { after: "x" },
          status: 200,
          input,
          fetchedAt: facts.fetchedAt,
        })),
        ...(given.state === undefined
          ? {}
          : { state: { version: 2, revision: "1", asOf: facts.fetchedAt } }),
        limits,
      },
      bodies: bodies.map(([, body]) => body),
      classes: new Set(),
    });
    return { step: done.plan, progress: artifacts.get("progress")?.data };
  };

  it("names the next request from the new answers and what it carried, until there is none", async () => {
    const runner = runnerOf({ "fuel/registers": paging });
    const page = (after: string) => ({ operations: [{ operation: "page", arguments: { after } }] });
    const first = await next(runner, []);
    expect(first.step).toEqual(page("start (0)"));
    expect((await next(runner, [], { state: "page 7" })).step).toEqual(page("page 7 (0)"));
    const second = await next(runner, ["page 8"], { progress: first.progress! });
    expect(second.step).toEqual(page("page 8 (1)"));
    const third = await next(runner, ["page 9"], { progress: second.progress! });
    expect(third.step).toEqual(page("page 9 (2)"));
    expect((await next(runner, [""], { progress: third.progress! })).step).toEqual({
      finish: true,
    });
    // It keeps nothing itself: another child goes on from what the last one carried.
    await runner.close();
    const other = runnerOf({ "fuel/registers": paging });
    expect((await next(other, ["page 9"], { progress: second.progress! })).step).toEqual(
      page("page 9 (2)"),
    );
  });
});

describe("installed artifacts", { timeout: 60_000 }, () => {
  /** The readers of a release whose files lie in a directory. */
  const install = (into: string, ...artifacts: InstalledArtifact[]): ArtifactSource => {
    for (const { path, file } of artifacts) writeFileSync(join(into, file), readFileSync(path));
    return releaseArtifacts({
      digest: createHash("sha256").update(into).digest("hex"),
      manifest: {
        sequence: 1,
        auxiliary: {},
        artifacts: artifacts.map(({ path: _, ...artifact }) => artifact),
      },
      locate: async (artifact) => ({ ...artifact, path: join(into, artifact.file) }),
    });
  };
  const border: ServedSlot[] = [
    { slot: "border/cbsa-bwt", modes: ["full"], decoders: [], plan: false },
  ];
  let into: string;
  let other: InstalledArtifact;
  beforeAll(async () => {
    into = mkdtempSync(join(tmpdir(), "importers-installed-"));
    other = await writeArtifact({
      family: "border/waits",
      entry: entryOf(source("../../../../packages/border/src/importers/waits.ts")),
      directory,
      name: () => "border.mjs",
      slots: border,
    });
  });
  afterAll(() => rmSync(into, { recursive: true, force: true }));
  const crossing = (runner: ImporterRunner) =>
    decode(runner, {
      feed: repoFeed("ca-cbsa-waits"),
      mode: "full",
      facts,
      payloads: plainPayloads({
        main: [fixture("border/src/__tests__/fixtures/cbsa-bwt-eng.csv")],
      }),
    });

  it("of another release share the children, and only a replaced one's goes", async () => {
    const shared = runnerOf(install(into, probe, other));
    const runner = shared;
    const before = await order(runner, { do: "nothing" });
    await crossing(runner);
    const pids = () => Object.fromEntries(runner.children().small.map((c) => [c.family, c.pid]));
    const { "border/waits": untouched } = pids();
    const replaced = await writeArtifact({
      family: "fuel/registers",
      entry: `globalThis.replaced = true;\n${entryOf(source("./importers/probe-importer.ts"))}`,
      directory,
      name: () => "probe-2.mjs",
      slots: SLOTS_OF_PROBE,
    });
    expect(replaced.digest).not.toBe(probe.digest);
    const next = shared.with(install(into, replaced, other));
    const after = await order(next, { do: "nothing" });
    expect(after.pid).not.toBe(before.pid);
    expect(after.served).toBe(1);
    expect(pids()).toEqual({ "border/waits": untouched, "fuel/registers": after.pid });
    await crossing(next);
    expect(pids()["border/waits"]).toBe(untouched);
  });

  it.each([
    ["changed", (path: string) => writeFileSync(path, `${readFileSync(path, "utf8")} `)],
    ["missing", (path: string) => rmSync(path)],
  ])("are refused when their file is %s, with nothing in its place", async (_how, damage) => {
    const runner = runnerOf(install(into, probe, other));
    damage(join(into, probe.file));
    await expect(order(runner, { do: "nothing" })).rejects.toThrow(
      /fuel\/registers (is not the bytes it is listed by|has no file)/,
    );
    expect(runner.children().small).toEqual([]);
    expect((await crossing(runner)).output.features.length).toBeGreaterThan(0);
  });

  it("are refused when the file runs other bytes than it was checked for", async () => {
    const lying = { ...rogue, digest: rogue.digest };
    const runner = runnerOf({ "fuel/registers": { ...lying, digest: probe.digest } });
    await expect(order(runner, { do: "nothing" })).rejects.toThrow(/not the bytes/);
  });

  it("are the ones the release lists, and looked for again once they could not be had", async () => {
    await expect(install(into, other).current("fuel/registers")).rejects.toThrow(
      "no importer is installed for fuel/registers",
    );
    const locate = vi.fn(async () => probe);
    locate.mockRejectedValueOnce(new Error("no space left"));
    const { path: _, ...listed } = probe;
    const digest = "a".repeat(64);
    const source = releaseArtifacts({
      digest,
      manifest: { sequence: 1, auxiliary: {}, artifacts: [listed] },
      locate,
    });
    await expect(source.current("fuel/registers")).rejects.toThrow("no space left");
    expect(await source.current("fuel/registers")).toEqual({ ...probe, release: digest });
    expect(await source.current("fuel/registers")).toEqual({ ...probe, release: digest });
    expect(locate).toHaveBeenCalledTimes(2);
  });

  it("run only on the platform they were built for", async () => {
    const elsewhere = NATIVE_PLATFORMS.filter((platform) => platform !== HOST_PLATFORM);
    const built = elsewhere.map(
      (platform): InstalledArtifact => ({ ...probe, target: "native", platform }),
    );
    const runner = runnerOf(install(into, ...built));
    // Asked before anything is fetched, and answered without starting anything.
    await expect(runner.artifact("fuel/registers")).rejects.toThrow(
      HOST_PLATFORM === undefined
        ? /fuel\/registers is native and unavailable here: a \S+ host cannot contain it/
        : /fuel\/registers is native and none is installed for/,
    );
    await expect(order(runner, { do: "nothing" })).rejects.toThrow(/is native/);
    expect(runner.children().small).toEqual([]);
  });

  it("run nowhere once they are refused, and a child at work on one ends", async () => {
    const runner = runnerOf(install(into, probe, other));
    const again = runner.with(install(into, probe, other));
    const { pid } = await order(runner, { do: "nothing" });
    await crossing(runner);
    const kept = runner.children().small.find(({ family }) => family === "border/waits")?.pid;
    const artifact = await runner.artifact("fuel/registers");
    const working = expect(order(runner, { do: "hang" })).rejects.toThrow(ImporterError);
    await vi.waitFor(() => expect(runner.children().small).toHaveLength(2));
    runner.refuse([probe.digest]);
    await working;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
    // Whoever asks, from whatever source, and with what was resolved before.
    for (const late of [runner, again]) {
      await expect(late.artifact("fuel/registers")).rejects.toThrow(/was withdrawn/);
      await expect(late.probe(artifact)).rejects.toThrow(/was withdrawn/);
      await expect(
        late.run(artifact, {
          lane: "small",
          bytes: 0,
          invoke: {} as never,
          bodies: [],
          classes: new Set(),
        }),
      ).rejects.toThrow(/was withdrawn/);
    }
    // What was not taken back goes on where it is.
    await crossing(again);
    expect(runner.children().small).toEqual([{ family: "border/waits", pid: kept }]);
  });

  it("run nowhere once their release is refused, and run on as part of another", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "importers-other-release-"));
    try {
      const runner = runnerOf(install(into, probe));
      const next = runner.with(install(elsewhere, probe));
      const { pid } = await order(runner, { do: "nothing" });
      const { release } = await runner.artifact("fuel/registers");
      runner.refuse([release as string]);
      await expect(runner.artifact("fuel/registers")).rejects.toThrow(/was withdrawn/);
      expect((await order(next, { do: "nothing" })).pid).not.toBe(pid);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("say what they serve when they are tried, and leave no child behind", async () => {
    const runner = runnerOf(install(into, probe));
    expect(await runner.probe(probe)).toEqual({ served: SLOTS_OF_PROBE, auxiliary: [] });
    expect(runner.children().small).toEqual([]);
    await expect(runner.probe({ ...rogue, digest: probe.digest })).rejects.toThrow();
  });
});

describe("an answer larger than there is room for", { timeout: 60_000 }, () => {
  const unlimited = limitsOf({});

  it("is bounded by the heap the service has, and by what its slot asks for where that is less", () => {
    const heap = heapBytes();
    const large = withinHeap(unlimited, true);
    const small = withinHeap(unlimited, false);
    expect(large.outputBytes / heap).toBeCloseTo(0.4, 2);
    expect(small.outputBytes / heap).toBeCloseTo(0.2, 2);
    // One large piece of work and three smaller ones at a time leave a heap that is not full of
    // ordinary records, which take half of what they weigh.
    expect((large.outputBytes + 3 * small.outputBytes) / 2).toBeLessThan(heap * 0.55);
    expect(large.artifactBytes).toBeLessThanOrEqual(256 * 1024 * 1024);
    expect(withinHeap({ ...unlimited, outputBytes: 1_000 }, true).outputBytes).toBe(1_000);
  });

  it("is what every invocation is given", async () => {
    const run = vi.spyOn(ImporterChild.prototype, "run");
    try {
      await order(runnerOf({ "fuel/registers": probe }), { do: "nothing" });
      expect(run.mock.calls[0]?.[0].invoke.limits).toEqual(withinHeap(unlimited, false));
    } finally {
      run.mockRestore();
    }
  });

  it("is given up while it arrives, and its child ends with it", async () => {
    const runner = runnerOf({ "fuel/registers": probe });
    const { pid } = await order(runner, { do: "nothing" });
    const body = Buffer.from(JSON.stringify({ do: "records", count: 5_000 }));
    const artifact = await runner.artifact("fuel/registers");
    const answer = runner.run(artifact, {
      lane: "small",
      bytes: body.length,
      invoke: {
        type: "invoke",
        slot: "fuel/minetur",
        operation: "decode",
        mode: "full",
        roles: ["main"],
        feed: { id: "xx-large" },
        facts,
        inputs: [
          {
            role: "main",
            use: "payload",
            encoding: "identity",
            delivery: "held",
            digest: createHash("sha256").update(body).digest("hex"),
            bytes: body.length,
          },
        ],
        limits: { ...unlimited, outputBytes: 1_000_000 },
      },
      bodies: [body],
      classes: new Set(["features"]),
    });
    await expect(answer).rejects.toThrow(/weighs more than 1000000 bytes/);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  });
});

describe("what a reader is asked and answers", { timeout: 60_000 }, () => {
  it("is held to its slot: a mode, a class or a source format it does not declare is refused", async () => {
    const runner = runnerOf({ "fuel/registers": probe });
    await expect(order(runner, { do: "mislabel" })).rejects.toThrow(
      /undeclared source format caltrans-lcs/,
    );
    await expect(order(runner, { do: "misclass" })).rejects.toThrow(/returns no situations/);
    await expect(decode(runner, { feed: fuel(), mode: "status", facts })).rejects.toThrow(
      /has no status decode/,
    );
    // JMA's reports only mean something beside the ones before them.
    await expect(
      decode(runner, { feed: repoFeed("jp-jma-quakes"), mode: "full", facts }),
    ).rejects.toThrow(/from the answers of its own plan alone/);
  });

  it("is refused where the host lacks a fact the slot needs, and is given no other", () => {
    const slot = SLOTS.get("charging/geofa")!;
    const all = { ...facts, endpointUrls: {}, payloadEvidence: {} };
    expect(factsFor(slot, all, "full")).toEqual({
      fetchedAt: facts.fetchedAt,
      endpointUrls: {},
      payloadEvidence: {},
    });
    const { payloadEvidence: _, ...without } = all;
    expect(() => factsFor(slot, without, "full")).toThrow(/needs the fact payloadEvidence/);
    expect(factsFor(SLOTS.get("charging/irve")!, all, "full")).toEqual({
      fetchedAt: facts.fetchedAt,
    });
    expect(() => factsFor(SLOTS.get("charging/ocm")!, all, "cell")).toThrow(/names its cell/);
  });

  it("never holds a credential, a request or a path, for any feed of the catalogue", async () => {
    const run = vi.fn(async () => {
      throw new Error("seen");
    });
    const runner: ImporterRunner = {
      artifact: async (family) => ({
        ...probe,
        family,
        slots: [...SLOTS].map(([slot, { modes }]) => ({
          slot,
          modes: [...modes],
          decoders: [],
          plan: false,
        })),
      }),
      run,
      with: () => runner,
      probe: run,
      children: () => ({ small: [], large: [], stream: [] }),
      refuse: () => {},
      close: async () => {},
    };
    let sent = 0;
    for (const feed of [...REPO_CATALOG.feeds, ...REPO_CATALOG.disabled]) {
      const [mode] = SLOTS.get(`${feed.domain}/${feed.format}`)!.modes;
      if (mode === undefined) continue;
      const cell = { id: "1/0/0", west: 0, south: 0, east: 1, north: 1 };
      const urls = { ...facts, cell, endpointUrls: {}, payloadEvidence: {}, retained: [] };
      await decode(runner, { feed, mode, facts: urls }).catch((err: Error) => {
        if (err.message !== "seen") expect(err.message).toMatch(/qualif|its own plan/);
      });
      const request = run.mock.lastCall as unknown as [unknown, { invoke: { feed: object } }];
      const seen = request[1].invoke.feed as Record<string, unknown>;
      if (seen["id"] !== feed.id) continue;
      sent++;
      for (const field of [
        "auth",
        "credentials",
        "file",
        "maintainers",
        "requestLimits",
        "terms",
      ]) {
        expect(seen, `${feed.id} ${field}`).not.toHaveProperty(field);
      }
      for (const endpoint of Object.values(seen["endpoints"] as object)) {
        expect(Object.keys(endpoint).filter((k) => !["geofa", "plan"].includes(k))).toEqual([]);
      }
    }
    expect(sent).toBeGreaterThan(200);
  });
});
