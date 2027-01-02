import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InstalledArtifact } from "../importers/artifacts.js";
import { ImporterError } from "../importers/child-process.js";
import { decode, type HeldState } from "../importers/decode.js";
import { assertSaid } from "../importers/operations.js";
import { acquire } from "../importers/plan.js";
import { SLOTS } from "../importers/registry.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { buildLedger, ledgerFacts, ledgerFeed, ledgerPort } from "./helpers/ledger.js";
import type { Misdeed } from "./importers/ledger-importer.js";

const AT = "2026-12-31T08:00:00Z";
const facts = ledgerFacts(AT);
let directory: string;
let artifact: InstalledArtifact;
const runners: ImporterRunner[] = [];
beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "importers-plan-"));
  artifact = await buildLedger(directory, 1, [1]);
}, 60_000);
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function runnerOf(over: Partial<Parameters<typeof createImporterRunner>[0]> = {}): ImporterRunner {
  const runner = createImporterRunner({ artifacts: { current: async () => artifact }, ...over });
  runners.push(runner);
  return runner;
}
const plan = (misdeed?: Misdeed, port = ledgerPort(), runner = runnerOf()) =>
  acquire(runner, { feed: ledgerFeed(misdeed), facts, port });

describe("a plan", { timeout: 30_000 }, () => {
  it("has its requests built by the host, and every answer handed to the decode in order", async () => {
    const port = ledgerPort();
    const { answers, importer } = await plan(undefined, port);
    expect(importer.digest).toBe(artifact.digest);
    expect(answers.map(({ request }) => request.operation)).toEqual(["recent", "window", "detail"]);
    expect(port.asked.map(({ url }) => url)).toEqual([
      "https://api.geonet.org.nz/quake?MMI=-1",
      "https://service.geonet.org.nz/fdsnws/event/1/query?starttime=2026-12-28T08%3A00%3A00.000Z&endtime=2026-12-31T08%3A00%3A00.000Z&format=xml",
      "https://api.geonet.org.nz/quake/2026p000001",
    ]);
  });

  it.each([
    ["undeclared", /asks for delete, which its slot does not declare/],
    ["stray-argument", /recent takes no argument url/],
    ["never-received", /item of detail occurs in nothing the reader was given: "2026p999999"/],
    ["future-window", /end of window is out of its bounds/],
    ["twice", /asks for the same window again/],
    ["too-many", /window budget exhausted \(64 a poll\)/],
  ] as const)(
    "that names something %s has none of that step's requests sent",
    async (what, why) => {
      const port = ledgerPort();
      await expect(plan(what, port)).rejects.toThrow(why);
      expect(port.asked.map(({ operation }) => operation)).toEqual(["recent"]);
    },
  );

  it("may not end while its answers leave a gap in what they have to cover", async () => {
    await expect(plan("gap")).rejects.toThrow(
      "GeoNet: the plan ends with window answered up to 2026-12-30T22:00:00.000Z alone",
    );
  });

  it("may leave something out only where nothing ends by its absence, and has no gap by that", async () => {
    await expect(plan("leaves-out")).rejects.toThrow("the plan ends with window answered up to");
    const slot = SLOTS.get("hazards/geonet")!;
    const { completeness } = slot;
    try {
      Object.assign(slot, { completeness: { absence: "ends" } });
      await expect(plan("leaves-out")).rejects.toThrow("may leave nothing out");
    } finally {
      Object.assign(slot, { completeness });
    }
  });

  it("may say of an answer only what the answer says", async () => {
    await expect(plan("misquote")).rejects.toThrow("which it does not say");
    const body = Buffer.from(
      "<alert><identifier>a.1</identifier><sent>2026-12-31T05:00:00-03:00</sent></alert>",
    );
    const said = (over: object) => () => assertSaid({ receipt: 0, ...over }, body);
    expect(said({})).not.toThrow();
    expect(said({ id: "a.1", publishedAt: "2026-12-31T08:00:00.000Z" })).not.toThrow();
    expect(said({ id: "a.10" })).toThrow("files an answer as a.10");
    expect(said({ id: "a" })).toThrow("files an answer as a,");
    expect(said({ publishedAt: "2026-12-31T05:00:00Z" })).toThrow("the clock 2026-12-31T05");
    expect(said({ expiresAt: "2026-12-31T09:00:00Z" })).toThrow("the clock 2026-12-31T09");
    expect(() => assertSaid({ receipt: 0, id: "a" }, undefined)).toThrow("does not say");
  });

  it("that never ends is ended, by its requests or its rounds", async () => {
    const port = ledgerPort();
    await expect(plan("endless", port)).rejects.toThrow(/budget exhausted|does not end/);
    expect(port.asked.length).toBeLessThanOrEqual(66);
  });

  it("holds no child while a request waits", async () => {
    const runner = runnerOf({
      layout: {
        small: { children: 1, active: 1, heapMb: 128 },
        large: { children: 1, active: 1, heapMb: 128 },
        stream: { children: 1, active: 1, heapMb: 128 },
      },
    });
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived = () => {};
    const asked = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const answering = ledgerPort();
    const slow = plan(
      undefined,
      ledgerPort({
        async perform(request) {
          arrived();
          await waiting;
          return answering.perform(request);
        },
      }),
      runner,
    );
    await asked;
    // The one place of the lane is free: another poll runs from start to end.
    expect((await plan(undefined, ledgerPort(), runner)).answers).toHaveLength(3);
    release();
    expect((await slow).answers).toHaveLength(3);
  });

  it("tells its port what the reader read whole, and what it refused", async () => {
    const settle = vi.fn(async () => {});
    await expect(plan("refuse", ledgerPort({ settle }))).rejects.toThrow(
      new ImporterError("decode", "the second answer is no event"),
    );
    const rounds = settle.mock.calls as unknown as [{ read?: object }[]][];
    expect(rounds.map(([round]) => round.map(({ read }) => read !== undefined))).toEqual([
      [],
      [true],
      [true, false],
    ]);
  });

  it("has what came before a failed request judged, then fails with that failure", async () => {
    const settle = vi.fn(async () => {});
    const port = ledgerPort();
    const failing = ledgerPort({
      settle,
      async perform(request) {
        if (request.operation === "detail") throw new Error("connection lost");
        return port.perform(request);
      },
    });
    await expect(plan(undefined, failing)).rejects.toThrow("connection lost");
    expect((settle.mock.calls as unknown as [unknown[]][]).map(([round]) => round.length)).toEqual([
      0, 1, 1,
    ]);
  });

  it("ends with its child, and the next poll starts one of its own", async () => {
    const runner = runnerOf();
    const port = ledgerPort();
    const pending = plan("hang", port, runner);
    await vi.waitFor(() => expect(port.asked).toHaveLength(1));
    const [child] = runner.children().small;
    process.kill(child!.pid!, "SIGKILL");
    await expect(pending).rejects.toThrow(/was killed by SIGKILL/);
    expect(port.asked).toHaveLength(1);
    expect((await plan(undefined, ledgerPort(), runner)).answers).toHaveLength(3);
  });

  it("is cancelled in its reader and between its requests", async () => {
    const runner = runnerOf();
    const during = new AbortController();
    const port = ledgerPort();
    const pending = acquire(runner, {
      feed: ledgerFeed("hang"),
      facts,
      port,
      signal: during.signal,
    });
    await vi.waitFor(() => expect(port.asked).toHaveLength(1));
    during.abort(new Error("the feed was withdrawn"));
    await expect(pending).rejects.toThrow("the feed was withdrawn");
    const between = new AbortController();
    const answering = ledgerPort();
    await expect(
      acquire(runner, {
        feed: ledgerFeed(),
        facts,
        signal: between.signal,
        port: {
          perform(request) {
            between.abort(new Error("the role was lost"));
            return answering.perform(request);
          },
        },
      }),
    ).rejects.toThrow("the role was lost");
    expect(answering.asked).toHaveLength(1);
  });

  it("asks for nothing twice when its answers are replayed", async () => {
    const first = ledgerPort();
    const { answers } = await plan(undefined, first);
    const kept = new Map(answers.map((answer) => [answer.request.url, answer]));
    const replayed = await plan(undefined, {
      ...ledgerPort(),
      async perform({ url }) {
        const answer = kept.get(url);
        if (answer === undefined) throw new Error(`${url} was not asked before`);
        return answer;
      },
    });
    expect(replayed.answers.map(({ request }) => request)).toEqual(first.asked);
  });
});

describe("a proposed state", { timeout: 30_000 }, () => {
  const held: HeldState = {
    version: 1,
    revision: "7",
    asOf: "2026-12-31T07:50:00.000Z",
    data: Buffer.from('{"polls":["2026-12-31T07:50:00Z"]}'),
  };
  const poll = async (misdeed?: Misdeed, state: HeldState | undefined = held) => {
    const runner = runnerOf();
    const feed = ledgerFeed(misdeed);
    const given = state ? { state } : {};
    const acquired = await acquire(runner, { feed, facts, port: ledgerPort(), ...given });
    return decode(runner, { feed, mode: "full", facts, acquired, ...given });
  };

  it("is made of the one the host gave, in the version the reader writes", async () => {
    const { state } = await poll();
    expect({ ...state, data: JSON.parse(Buffer.from(state!.data).toString()) }).toEqual({
      version: 1,
      data: { polls: ["2026-12-31T07:50:00Z", AT] },
    });
  });

  it("in another version than the reader declares is refused", async () => {
    await expect(poll("other-version")).rejects.toThrow(/proposes a state of version 2/);
  });

  it("is never made by a reader that cannot read the current one: it refuses before any request", async () => {
    const port = ledgerPort();
    await expect(
      acquire(runnerOf(), { feed: ledgerFeed(), facts, port, state: { ...held, version: 2 } }),
    ).rejects.toThrow(
      /the state of hazards\/geonet is in version 2 \(revision 7, of 2026-12-31T07:50:00.000Z\), and the installed importer [0-9a-f]{12} reads version 1: install one that reads it/,
    );
    expect(port.asked).toEqual([]);
  });

  it("cannot be had from payloads alone", async () => {
    await expect(
      decode(runnerOf(), { feed: ledgerFeed(), mode: "full", facts, payloads: {} }),
    ).rejects.toThrow(/decoded from the answers of its own plan alone/);
  });
});
