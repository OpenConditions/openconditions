import { afterAll, beforeAll, expect, it } from "vitest";
import {
  AREA,
  EVENTS,
  FLOW,
  KIND,
  PARKING,
  Random,
  type SourceName,
} from "../../services/federation/src/__tests__/random-world.integration.js";
import { TwoInstances } from "../../services/federation/src/__tests__/two-instances.integration.js";
import { recordApi } from "../../services/ingest/src/__tests__/helpers/record-api.js";

/**
 * Two instances over signed HTTP, the one publishing what a random world
 * reports, the other reading it through lost answers, restarts, late pushes
 * and restored copies. After every step the public record API of each is asked
 * the same at the same instants, and they have to agree; and nothing of what
 * was erased may be left anywhere in the receiver's tables.
 *
 * Seeded, so a failure repeats: `TWO_INSTANCES_SEED` runs one seed, and
 * `TWO_INSTANCES_STEPS` sets how far each goes.
 */
type Rec = Record<string, unknown>;
type Api = Awaited<ReturnType<typeof recordApi>>;

const STEPS = Number(process.env["TWO_INSTANCES_STEPS"] ?? 40);
const SEEDS = process.env["TWO_INSTANCES_SEED"]?.split(",").map(Number) ?? [1, 2, 3];
/** Seconds after the last word of the publisher at which both are asked: on both sides of every limit. */
const LATER = [0, 599, 1799, 1801, 3599, 3601];

const QUESTIONS: Readonly<Record<SourceName, readonly string[]>> = {
  [EVENTS]: [`/situations?source=${EVENTS}&kind=${KIND}&bbox=${AREA.join(",")}`],
  [FLOW]: [
    `/features?source=${FLOW}`,
    `/observations/latest?source=${FLOW}&property=traffic.speed`,
    `/observations/grid?source=${FLOW}&property=traffic.speed&bbox=4,52,6,53&cellDeg=0.1&since=2020-01-01T00:00:00Z`,
  ],
  [PARKING]: [
    `/offers?source=${PARKING}`,
    `/observations/latest?source=${PARKING}&property=parking.available`,
    `/observations/grid?source=${PARKING}&property=parking.available&bbox=8,48,9,50&cellDeg=1&since=2020-01-01T00:00:00Z`,
  ],
};

/** A record without what each instance adds of its own: the receipt, and until when it may be shown. */
function content(record: Rec, sameRow: boolean): Rec {
  const { validUntil: _valid, ...rest } = record;
  const { expiresAt: _until, ...freshness } = record["freshness"] as Rec;
  const { originChain: _receipt, ...provenance } = record["provenance"] as Rec;
  const plain = { ...rest, freshness, provenance } as Rec;
  if (sameRow) return plain;
  // Collected by each itself: every instance counts its own revisions, from when it first saw them.
  const { revision: _revision, recordedAt: _recorded, contentHash: _hash, ...stated } = plain;
  const { instanceId: _instance, ...of } = provenance;
  const { fetchedAt: _fetched, ...fresh } = freshness;
  return { ...stated, provenance: of, freshness: fresh };
}

async function ask(api: Api, question: string, sameRow: boolean): Promise<unknown[]> {
  const answers: unknown[] = [];
  for (let cursor: unknown = ""; cursor !== null; ) {
    const url = `${question}${cursor === "" ? "" : `&cursor=${encodeURIComponent(String(cursor))}`}`;
    const res = await api.inject({ method: "GET", url });
    if (res.statusCode !== 200) throw new Error(`${url}: ${res.statusCode} ${res.body}`);
    const body = res.json() as Rec;
    if (body["cells"] !== undefined) return body["cells"] as unknown[];
    answers.push(...(body["records"] as Rec[]).map((r) => content(r, sameRow)));
    cursor = body["next"] ?? null;
  }
  return answers.sort((x, y) =>
    ((x as Rec)["id"] as string) < ((y as Rec)["id"] as string) ? -1 : 1,
  );
}

/** What the coverage counts of a source, without the country only its own catalogue knows. */
async function counted(api: Api, source: string): Promise<unknown[]> {
  const res = await api.inject({ method: "GET", url: "/coverage" });
  return ((res.json() as Rec)["coverage"] as Rec[])
    .filter((row) => (row["sources"] as string[]).includes(source))
    .map((row) => [row["class"], row["kind"], row["property"], row["records"]])
    .sort();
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
    let asked = "";
    let compared = 0;
    const at = { now: new Date() };
    const apis = async () => ({
      there: await recordApi(two.publisher.sql, () => at.now),
      here: await recordApi(two.receiver.sql, () => at.now),
    });
    try {
      for (let step = 1; step <= STEPS; step += 1) {
        await two.step();
        await two.settle();
        expect(await two.remains()).toEqual([]);
        const { there, here } = await apis();
        for (const source of [EVENTS, FLOW, PARKING] as const) {
          const standing = two.standing(source);
          for (const seconds of LATER) {
            at.now = new Date(two.nowMs() + seconds * 1000);
            for (const question of QUESTIONS[source]) {
              // Collected by each itself, and one of them back from an older copy: what a poll leaves
              // out all at once each holds on to for a while, by what it held before.
              const counts = question.startsWith("/observations/grid");
              if (standing === "collected" && counts) continue;
              asked = `${question} ${seconds} s later`;
              const answer = async (api: Api) => {
                const records = await ask(api, question, standing === "received");
                return standing === "collected"
                  ? records.filter((record) => two.reported(source, JSON.stringify(record)))
                  : records;
              };
              const shown = await answer(here);
              if (standing === "denied") {
                expect(shown, asked).toEqual([]);
                continue;
              }
              const published = await answer(there);
              expect(shown, asked).toEqual(published);
              compared += published.length;
            }
            if (source !== EVENTS && standing === "received") {
              asked = `coverage of ${source} ${seconds} s later`;
              expect(await counted(here, source), asked).toEqual(await counted(there, source));
            }
          }
        }
        await Promise.all([there.close(), here.close()]);
      }
    } catch (err) {
      const told = two.log.slice(-25).join("\n");
      throw new Error(`seed ${seed}, ${asked}\n${told}\n${(err as Error).message}`, { cause: err });
    }
    // A run that compared next to nothing would prove nothing.
    expect(compared).toBeGreaterThan(STEPS * 10);
  },
  STEPS * 10_000,
);
