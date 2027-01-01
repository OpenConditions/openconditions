import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type RecordClass,
  tell,
} from "../../services/federation/src/__tests__/publisher-timeline.js";
import {
  AREA,
  EVENTS,
  FLOW,
  KIND,
  PARKING,
  Random,
  SOURCES,
  type SourceName,
} from "../../services/federation/src/__tests__/random-world.integration.js";
import { TwoInstances } from "../../services/federation/src/__tests__/two-instances.integration.js";
import { recordApi } from "../../services/ingest/src/__tests__/helpers/record-api.js";

/**
 * Two instances over signed HTTP, the one publishing what a random world
 * reports, the other reading it through lost answers, restarts, late pushes
 * and restored copies. After every step the public record API of each is asked
 * the same at the same instants. What the publisher answers is held against
 * what was put into it, and what the receiver answers against that: whole
 * records, until when each is shown, and from whom it says it has them. The
 * receiver may refuse a source only for a reason outside it, as a whole, and
 * has to say so. Nothing of what was erased may be left anywhere in its tables.
 *
 * Seeded, so a failure repeats: `TWO_INSTANCES_SEED` runs one seed, and
 * `TWO_INSTANCES_STEPS` sets how far each goes.
 */
type Rec = Record<string, unknown>;
type Api = Awaited<ReturnType<typeof recordApi>>;

const STEPS = Number(process.env["TWO_INSTANCES_STEPS"] ?? 30);
const SEEDS = process.env["TWO_INSTANCES_SEED"]?.split(",").map(Number) ?? [1, 2, 3];
/**
 * Seconds after the last word of the publisher at which both are asked: on
 * both sides of every limit of a source polled just then. Each is also asked
 * around the next instants at which something really ends.
 */
const LATER = [0, 599, 1799, 1801, 3599, 3601];

const RECORDS: Readonly<Record<SourceName, readonly [RecordClass, string][]>> = {
  [EVENTS]: [["situation", `/situations?source=${EVENTS}&kind=${KIND}&bbox=${AREA.join(",")}`]],
  [FLOW]: [
    ["feature", `/features?source=${FLOW}`],
    ["observation", `/observations/latest?source=${FLOW}&property=traffic.speed`],
  ],
  [PARKING]: [
    ["offer", `/offers?source=${PARKING}`],
    ["observation", `/observations/latest?source=${PARKING}&property=parking.available`],
  ],
};
const GRIDS: Readonly<Partial<Record<SourceName, string>>> = {
  [FLOW]: `/observations/grid?source=${FLOW}&property=traffic.speed&bbox=4,52,6,53&cellDeg=0.1&since=2020-01-01T00:00:00Z`,
  [PARKING]: `/observations/grid?source=${PARKING}&property=parking.available&bbox=8,48,9,50&cellDeg=1&since=2020-01-01T00:00:00Z`,
};

/** Every page of an answer, as it is given. */
async function ask(api: Api, question: string): Promise<Rec[]> {
  const answers: Rec[] = [];
  for (let cursor: unknown = ""; cursor !== null; ) {
    const url = `${question}${cursor === "" ? "" : `&cursor=${encodeURIComponent(String(cursor))}`}`;
    const res = await api.inject({ method: "GET", url });
    if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
    const body = res.json() as Rec;
    if (body["cells"] !== undefined) return body["cells"] as Rec[];
    answers.push(...(body["records"] as Rec[]));
    cursor = body["next"] ?? null;
  }
  return answers;
}

/** What a record says and of what. Collected by each itself, since when is each one's own to know. */
const gist = (record: Rec): [string, unknown] => [
  String((record["subject"] as Rec | undefined)?.["featureId"] ?? record["id"]),
  record["result"] ?? record["elements"],
];

/** What the coverage counts of a source, without the country only its own catalogue knows. */
async function counted(api: Api, source: string): Promise<unknown[]> {
  const res = await api.inject({ method: "GET", url: "/coverage" });
  return ((res.json() as Rec)["coverage"] as Rec[])
    .filter((row) => (row["sources"] as string[]).includes(source))
    .map((row) => [row["class"], row["kind"], row["property"], row["records"]])
    .sort();
}

/** What was compared of each source, how often the receiver had to show it, and why it did not. */
interface Tally {
  records: Record<SourceName, number>;
  held: Record<SourceName, number>;
  /** Given up by the receiver, for what it may give up a source for. */
  refused: number;
  /** Withheld by the publisher. */
  denied: number;
  recovered: number;
}
const noTally = (): Tally => ({
  records: { [EVENTS]: 0, [FLOW]: 0, [PARKING]: 0 },
  held: { [EVENTS]: 0, [FLOW]: 0, [PARKING]: 0 },
  refused: 0,
  denied: 0,
  recovered: 0,
});

const allRight = (wrong: readonly string[]) => {
  if (wrong.length > 0) throw new Error(wrong.join("\n"));
};

/** Asks both all there is to ask at the instant they settled and later, and fails where one is wrong. */
async function inspect(
  two: TwoInstances,
  tally = noTally(),
  refusedBefore = new Set<SourceName>(),
): Promise<void> {
  const at = { now: new Date() };
  const [there, here] = await Promise.all([
    recordApi(two.publisher.sql, () => at.now),
    recordApi(two.receiver.sql, () => at.now),
  ]);
  const now = two.nowMs();
  let asked = "";
  try {
    for (const source of SOURCES) {
      if (two.collects(source)) {
        two.timeline.shows(source, false);
        for (const seconds of LATER) {
          at.now = new Date(now + seconds * 1000);
          for (const [cls, question] of RECORDS[source]) {
            asked = `${question} ${seconds} s later, collected by both`;
            const [published, shown] = (
              await Promise.all([there, here].map((api) => ask(api, question)))
            )
              // One of them may be back from an older copy. What a poll leaves out all at once each
              // holds on to for a while, by what it held before.
              .map((records) => records.filter((r) => two.reported(source, JSON.stringify(r))));
            const gists = (records: Rec[] = []) =>
              Object.fromEntries(records.map(gist).sort(([x], [y]) => (x < y ? -1 : 1)));
            expect(gists(shown), asked).toEqual(gists(published));
            // What both were told, and nobody's receipt: each has it from the source.
            expect(shown, asked).toHaveLength(
              two.timeline.expected(source, cls, at.now.getTime()).length,
            );
            tally.records[source] += published?.length ?? 0;
            for (const record of shown ?? [])
              expect((record["provenance"] as Rec)["originChain"] ?? [], asked).toEqual([]);
          }
        }
        continue;
      }
      const verdict = two.timeline.judge(source, now);
      asked = `${source} is ${tell(verdict)}`;
      const { refused, wrong } = two.timeline.refusal(source, now, await two.standing(source));
      allRight(wrong);
      if (verdict.kind === "held") {
        tally.held[source] += 1;
        if (refusedBefore.delete(source)) tally.recovered += 1;
      } else if (verdict.kind === "denied") tally.denied += 1;
      else if (refused) {
        tally.refused += 1;
        refusedBefore.add(source);
      }
      // What it shows now it gives up later for no reason of time.
      two.timeline.shows(source, verdict.kind !== "denied" && !refused);
      const instants = [
        ...LATER.map((seconds) => now + seconds * 1000),
        ...two.timeline.turns(source, now),
      ];
      for (const instant of instants) {
        at.now = new Date(instant);
        const when = `at ${at.now.toISOString()}, ${source} being ${tell(verdict)}`;
        for (const [cls, question] of RECORDS[source]) {
          asked = `${question} ${when}`;
          const [published, shown] = (await Promise.all(
            [there, here].map((api) => ask(api, question)),
          )) as [Rec[], Rec[]];
          if (verdict.kind === "denied") {
            expect(shown, asked).toEqual([]);
            continue;
          }
          allRight(
            two.timeline.compare(source, cls, { at: instant, now, refused }, published, shown),
          );
          if (!refused) tally.records[source] += published.length;
        }
        const grid = GRIDS[source];
        if (grid === undefined) continue;
        asked = `${grid} ${when}`;
        expect(await ask(here, grid), asked).toEqual(
          refused || verdict.kind === "denied" ? [] : await ask(there, grid),
        );
        if (refused) continue;
        asked = `coverage ${when}`;
        expect(await counted(here, source), asked).toEqual(await counted(there, source));
      }
    }
  } catch (err) {
    const told = two.log.slice(-25).join("\n");
    throw new Error(`${asked}\n${told}\n${(err as Error).message}`, { cause: err });
  } finally {
    await Promise.all([there.close(), here.close()]);
  }
}

let two: TwoInstances;
beforeAll(async () => {
  two = await TwoInstances.start();
}, 120_000);
afterAll(async () => {
  await two?.close();
}, 60_000);

it.each(SEEDS)(
  "show the same after every step of seed %i, and nothing that was erased",
  async (seed) => {
    await two.begin(new Random(seed));
    const tally = noTally();
    const refused = new Set<SourceName>();
    for (let step = 1; step <= STEPS; step += 1) {
      await two.step();
      await two.settle();
      expect(await two.remains(), `seed ${seed}, step ${step}`).toEqual([]);
      await inspect(two, tally, refused).catch((err: Error) => {
        throw new Error(`seed ${seed}, step ${step}: ${err.message}`, { cause: err });
      });
    }
    // A run that compared next to nothing would prove nothing, and neither would one in which
    // the receiver hardly ever had to show a source.
    const said = `seed ${seed}: ${JSON.stringify(tally)}`;
    const total = (of: Record<SourceName, number>) => Object.values(of).reduce((x, y) => x + y);
    expect(total(tally.records), said).toBeGreaterThan(STEPS * 10);
    expect(total(tally.held), said).toBeGreaterThan(STEPS / 3);
    expect(total(tally.held), said).toBeGreaterThan(tally.refused);
  },
  STEPS * 10_000,
);

/** Two incidents in the area, the first of which has to be renewed in time. */
async function twoIncidents(firstUntil: number): Promise<(until: number | undefined) => void> {
  await two.begin(new Random(7));
  const { situations } = two.world;
  const start = two.nowMs();
  situations.clear();
  const renew = (until: number | undefined) => {
    situations.set("first", {
      place: [4.9, 52.37],
      kind: "incident",
      text: 1,
      ...(until === undefined ? {} : { expiresAt: new Date(start + until * 1000).toISOString() }),
    });
  };
  renew(firstUntil);
  situations.set("second", { place: [4.95, 52.4], kind: "incident", text: 1 });
  await two.report(EVENTS);
  return renew;
}

it.each([146, 200])(
  "shows both again at once when it is back after %i s, though it missed a renewal",
  async (back) => {
    const renew = await twoIncidents(181);
    await two.settle();
    await inspect(two);
    // While the receiver is away the first is renewed, and the second changes.
    two.elapse(120);
    renew(430);
    two.world.situations.get("second")!.text += 1;
    await two.report(EVENTS);
    two.elapse(back - 120);
    expect(two.timeline.judge(EVENTS, two.nowMs())).toEqual({ kind: "held" });
    await two.settle();
    await inspect(two);
  },
  120_000,
);

it("lets a record that is not renewed end by itself, and keeps the rest", async () => {
  // Polled every 120 s, and the source stops. The first ends at 300.
  await twoIncidents(300);
  await two.settle();
  await inspect(two);
  for (const seconds of [290, 11, 200]) {
    two.elapse(seconds);
    expect(two.timeline.judge(EVENTS, two.nowMs())).toEqual({ kind: "held" });
    await two.settle();
    await inspect(two);
    expect(await two.standing(EVENTS)).toMatchObject({ state: "current" });
  }
  expect(two.timeline.expected(EVENTS, "situation", two.nowMs())).toHaveLength(1);
}, 120_000);

it("does not begin with a source whose renewal cannot come in time, says so, and begins once it can", async () => {
  // Due 30 s after the poll that would renew it: less than one lost answer takes.
  const renew = await twoIncidents(150);
  expect(two.timeline.judge(EVENTS, two.nowMs())).toEqual({
    kind: "strained",
    deadline: two.nowMs() + 150_000,
    because: `oc:situation:${EVENTS}:first has to be renewed`,
    next: two.nowMs() + 120_000,
  });
  await two.settle();
  await inspect(two);
  expect((await two.standing(EVENTS)).state).not.toBe("current");
  // The other sources have no part in it.
  for (const source of [FLOW, PARKING] as const) {
    const { state, log } = await two.standing(source);
    expect(state, source).toBe("current");
    expect(log.filter((line) => line.includes("released"))).toEqual([]);
  }
  two.elapse(120);
  renew(undefined);
  await two.report(EVENTS);
  expect(two.timeline.judge(EVENTS, two.nowMs())).toEqual({ kind: "held" });
  await two.settle();
  await inspect(two);
  expect((await two.standing(EVENTS)).state).toBe("current");
}, 120_000);

it("keeps a source it shows though a renewal of one record cannot come in time", async () => {
  const renew = await twoIncidents(181);
  await two.settle();
  await inspect(two);
  two.elapse(120);
  renew(270);
  await two.report(EVENTS);
  for (const seconds of [0, 149, 2]) {
    two.elapse(seconds);
    expect(two.timeline.judge(EVENTS, two.nowMs())).toEqual({ kind: "held" });
    await two.settle();
    await inspect(two);
    expect((await two.standing(EVENTS)).state).toBe("current");
  }
  expect(two.timeline.expected(EVENTS, "situation", two.nowMs())).toHaveLength(1);
}, 120_000);

it("notices a receiver whose tables are wrong in one place", async () => {
  await twoIncidents(1200);
  await two.settle();
  await inspect(two);
  const { sql } = two.receiver;
  const grant = sql`SELECT ref FROM conditions.peer_grant WHERE source_id = ${EVENTS}`;
  const first = sql`
    SELECT ref FROM conditions.peer_record WHERE record_id = ${`oc:situation:${EVENTS}:first`}`;
  const member = sql`grant_ref IN (${grant}) AND class = 'situation' AND item IN (${first})`;
  const wrongs: [RegExp, () => Promise<unknown>, () => Promise<unknown>][] = [
    [
      /first at .+: not shown/,
      () => sql`UPDATE conditions.peer_member SET baseline = baseline - 1 WHERE ${member}`,
      () => sql`UPDATE conditions.peer_member SET baseline = baseline + 1 WHERE ${member}`,
    ],
    [
      /first at .+: ends .+ and is shown until/,
      () =>
        sql`UPDATE conditions.peer_member SET expires_at = expires_at - interval '10 seconds' WHERE ${member}`,
      () =>
        sql`UPDATE conditions.peer_member SET expires_at = expires_at + interval '10 seconds' WHERE ${member}`,
    ],
    [
      /second at .+: ends .+ and is shown until/,
      () =>
        sql`UPDATE conditions.peer_grant SET records_until = records_until + interval '10 seconds' WHERE source_id = ${EVENTS}`,
      () =>
        sql`UPDATE conditions.peer_grant SET records_until = records_until - interval '10 seconds' WHERE source_id = ${EVENTS}`,
    ],
    [
      /first at .+: was first said .+, and received/,
      () =>
        sql`UPDATE conditions.peer_record SET received_at = received_at - interval '1 day' WHERE ref IN (${first})`,
      () =>
        sql`UPDATE conditions.peer_record SET received_at = received_at + interval '1 day' WHERE ref IN (${first})`,
    ],
    [
      /to be shown, and refused/,
      () =>
        sql`UPDATE conditions.peer_grant SET state = 'closed', reason = 'released', closed_at = now() WHERE source_id = ${EVENTS}`,
      () =>
        sql`UPDATE conditions.peer_grant SET state = 'current', reason = NULL, closed_at = NULL WHERE source_id = ${EVENTS}`,
    ],
  ];
  for (const [says, spoil, mend] of wrongs) {
    await spoil();
    await expect(inspect(two), String(says)).rejects.toThrow(says);
    await mend();
    await inspect(two);
  }
}, 180_000);
