import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { readAs, scheduleOf } from "../acquisition/execution.js";
import { type PermittedFeed, permitAcquisition } from "../acquisition/permit.js";
import { registerApiRoutes } from "../api/routes.js";
import { alignRows, settleEndpoints } from "../authority/endpoint-account.js";
import { guardEffects, NOTHING_PUBLISHED } from "../authority/permit.js";
import { readEndpointStatus } from "../endpoint-status.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { answeredOnly, type Heard, heardWhole } from "../pipeline/heard.js";
import { PARTS, type Part } from "../pipeline/roles.js";
import { archiveReadiness } from "../setup/recovery.js";
import {
  admitWork,
  approveFeed,
  endAttempts,
  recordPoll,
  testAuthority,
} from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { askedAt } from "./helpers/endpoint-account.js";
import { age, exported, sweepNow } from "./helpers/scheduled-worker.js";
import { registry, situationDraft, writeSituations } from "./helpers/situations.js";

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
}, 60_000);
afterEach(() => db?.close());

const IRVE = repoFeed("fr-irve-charging");
/** Two of its endpoints state prices. */
const mobidata = repoFeed("de-bw-mobidata-charging");
const HOUR = 3600;
const DAY = 24 * HOUR;

/** Admits one poll of `feed` as it is now. */
async function admittedOnly(feed: PermittedFeed) {
  await approveFeed(db.sql, feed);
  const at = new Date().toISOString();
  const end = await admitWork(await testAuthority(db.sql), { feed, purpose: "poll", at });
  if (!("permit" in end)) throw new Error(end.refused.reason);
  return end.permit;
}
/** The same, ended without a word. */
async function admitted(feed: PermittedFeed) {
  const permit = await admittedOnly(feed);
  await endAttempts(db.sql, feed.id);
  return permit;
}

/** A poll of `feed` that its publisher answered, and what it accepts of its endpoints: nothing, if not said. */
const settle = async (
  feed: PermittedFeed,
  heard: Partial<Heard> = {},
  over: { wrote?: readonly Part[]; networkValidated?: boolean } = {},
) => {
  const permit = await admitted(feed);
  const nothing = { ...answeredOnly(heardWhole(feed)), answered: [] };
  await db.sql.begin((tx) =>
    settleEndpoints(tx, permit, {
      heard: { ...nothing, ...heard },
      networkValidated: true,
      ...over,
    }),
  );
  return permit.attemptId;
};
/** Everything that stands of the feed is accepted. */
const accept = (feed: PermittedFeed, over: Partial<Heard> = {}, wrote: readonly Part[] = []) =>
  settle(feed, { parts: heardWhole(feed).parts, ...over }, { wrote });

type Row = Record<`${Part}_until`, string | null> & {
  role: string;
  confirms: boolean;
  ended: string[];
  failures: number;
  requested_at: string | null;
  answer_attempt: string | null;
  accepted_attempt: string | null;
};
/** The rows of a source by role, to the microsecond. */
async function rows(id = IRVE.id): Promise<Record<string, Row>> {
  const all = await db.sql<Row[]>`
    SELECT role, confirms, ended, failures, requested_at::text, answer_attempt, accepted_attempt,
           readings_until::text, offers_until::text, records_until::text
      FROM conditions.source_endpoint WHERE source_id = ${id} ORDER BY role`;
  return Object.fromEntries(all.map((row) => [row.role, row]));
}
/** Until when each part of a source stands, to the microsecond. */
async function stands(id = IRVE.id) {
  const [row] = await db.sql<Record<Part, string | null>[]>`
    SELECT min(readings_until)::text AS readings, min(offers_until)::text AS offers,
           min(records_until)::text AS records
      FROM conditions.source_endpoint WHERE source_id = ${id}`;
  return { ...row! };
}
const never = "1970-01-01 00:00:00+00";
const set = (role: string, change: Record<string, unknown>) =>
  db.sql`UPDATE conditions.source_endpoint SET ${db.sql(change as never)} WHERE role = ${role}`;
const minutesLeft = async (id = IRVE.id) => {
  const ends = await stands(id);
  return Object.fromEntries(
    PARTS.map((part) => {
      const at = Date.parse(ends[part]!);
      return [part, at < 1e9 ? "never" : Math.round((at - Date.now()) / 60_000)];
    }),
  );
};

/** IRVE with other endpoints than the catalogue gives it, under the same name. */
const withEndpoints = (change: (endpoints: typeof IRVE.endpoints) => object) =>
  permitAcquisition({ ...IRVE, endpoints: change(IRVE.endpoints) as typeof IRVE.endpoints });
const withoutPrices = withEndpoints(({ tariffs: _, ...rest }) => rest);

describe("the rows of a feed's endpoints", () => {
  it("are there before its first request, and nothing of them stands", async () => {
    await admitted(IRVE);
    expect(await rows()).toMatchObject({
      main: { confirms: false, records_until: never, readings_until: null, offers_until: null },
      status: { confirms: true, readings_until: never, records_until: null },
      tariffs: { confirms: false, offers_until: never, accepted_attempt: null },
    });
  });

  it("are left alone by an admission that finds them as the feed is", async () => {
    await accept(IRVE);
    const version = () =>
      db.sql`SELECT role, xmin::text FROM conditions.source_endpoint ORDER BY role`;
    const before = await version();
    await admitted(IRVE);
    expect(await version()).toEqual(before);
  });

  it("give prices an endpoint of their own without moving when they end", async () => {
    await accept(withoutPrices);
    // The register was accepted by a poll that wrote no price, so the two parts differ.
    await set("main", { offers_until: "2030-01-02T03:04:05.123456Z" });
    const before = await stands();
    expect((await rows())["main"]).toMatchObject({ offers_until: before.offers });
    await admitted(IRVE);
    expect(await stands()).toEqual(before);
    const { main, tariffs } = await rows();
    expect(main!.offers_until).toBeNull();
    // It stands by the acceptance that the prices stood by until now.
    expect(tariffs).toMatchObject({
      offers_until: before.offers,
      accepted_attempt: main!.accepted_attempt,
      answer_attempt: null,
      requested_at: null,
    });
    // And back again, when that endpoint goes.
    await admitted(withoutPrices);
    expect(await stands()).toEqual(before);
    expect(Object.keys(await rows())).toEqual(["main", "status"]);
  });

  it("keep a part to its end where the endpoint that ended first is removed", async () => {
    await accept(mobidata);
    const { id } = mobidata;
    for (const [sooner, later] of [
      ["tariffs", "associations"],
      ["associations", "tariffs"],
    ] as const) {
      await admitted(mobidata);
      await set(sooner, { offers_until: "2030-01-01T00:00:00Z" });
      await set(later, { offers_until: "2031-01-01T00:00:00Z" });
      const before = await stands(id);
      const { [sooner]: _, ...endpoints } = mobidata.endpoints;
      await admitted(permitAcquisition({ ...mobidata, endpoints } as typeof mobidata));
      expect((await rows(id))[sooner]).toBeUndefined();
      expect(await stands(id)).toEqual(before);
    }
  });

  it("keep what the sweep ended ended for an endpoint that takes it over", async () => {
    await accept(withoutPrices);
    // The sweep ended the prices. An endpoint that takes them over finds them ended.
    await set("main", { ended: ["offers"] });
    const before = await stands();
    await admitted(IRVE);
    expect(await stands()).toEqual(before);
    expect(await rows()).toMatchObject({ main: { ended: [] }, tariffs: { ended: ["offers"] } });
  });

  /** Whether everything a source is read from was accepted since an instant. */
  const acceptedSince = async (since: Date, id = IRVE.id) =>
    (await db.sql`SELECT conditions.accepted_since(${id}, ${since}) AS yes`)[0]!["yes"];
  const sitesAndStates = { readings: ["status"], offers: [], records: ["main"] };

  it("do not count a part as accepted that nobody accepted, for the endpoint that takes it over", async () => {
    const cut = new Date(Date.now() - 60_000);
    await settle(IRVE, { parts: sitesAndStates });
    expect((await rows())["tariffs"]).toMatchObject({ offers_until: never });
    expect(await acceptedSince(cut)).toBe(false);
    // The register speaks for the prices from now on, and has said nothing of them yet.
    await admitted(withoutPrices);
    expect((await rows())["main"]).toMatchObject({ offers_until: never, accepted_attempt: null });
    expect(await acceptedSince(cut)).toBe(false);
    await settle(withoutPrices, { parts: { readings: ["status"], offers: [], records: ["main"] } });
    expect(await acceptedSince(cut)).toBe(false);
    await accept(withoutPrices);
    expect(await acceptedSince(cut)).toBe(true);
  });

  it("go by the earlier acceptance where an endpoint takes a part over", async () => {
    const first = await accept(IRVE);
    await db.sql`UPDATE conditions.source_endpoint SET accepted_at = accepted_at - interval '1 hour'`;
    const cut = new Date(Date.now() - 60_000);
    await settle(IRVE, { parts: sitesAndStates });
    expect(await acceptedSince(cut)).toBe(false);
    await admitted(withoutPrices);
    expect((await rows())["main"]).toMatchObject({ accepted_attempt: String(first) });
    expect(await acceptedSince(cut)).toBe(false);
    await accept(withoutPrices);
    expect(await acceptedSince(cut)).toBe(true);
    // Both parts stand by an acceptance since, so nobody waits for another after this.
    await admitted(IRVE);
    await admitted(withoutPrices);
    expect(await acceptedSince(cut)).toBe(true);
  });

  it("do not forget that an endpoint which leaves was never accepted for what the others state too", async () => {
    const cut = new Date(Date.now() - 60_000);
    const { id } = mobidata;
    const { offers, ...others } = heardWhole(mobidata).parts;
    expect(offers).toEqual(["tariffs", "associations"]);
    await settle(mobidata, { parts: { ...others, offers: ["associations"] } });
    expect(await acceptedSince(cut, id)).toBe(false);
    const { tariffs: _, ...endpoints } = mobidata.endpoints;
    const left = permitAcquisition({ ...mobidata, endpoints } as typeof mobidata);
    await admitted(left);
    expect((await rows(id))["associations"]).toMatchObject({ offers_until: never });
    expect(await acceptedSince(cut, id)).toBe(false);
    await accept(left);
    expect(await acceptedSince(cut, id)).toBe(true);
  });

  it("give a new endpoint the acceptance of everything it takes over", async () => {
    const align = (wanted: [role: string, ...vouches: Part[]][]) =>
      db.sql.begin((tx) =>
        alignRows(
          tx,
          "moved",
          wanted.map(([role, ...vouches]) => ({ role, request: role, confirms: true, vouches })),
        ),
      );
    const now = new Date();
    const taken = async () => {
      const [row] = await db.sql`SELECT accepted_at, accepted_attempt, cadence_sec
        FROM conditions.source_endpoint WHERE source_id = 'moved' AND role = 'all'`;
      return row;
    };
    const until = (part: Part, at: Date | string) => ({ [`${part}_until`]: at });
    const accepted = (attempt: number, at: Date) => ({
      accepted_at: at,
      accepted_attempt: attempt,
      cadence_sec: 300,
    });
    const hourAgo = new Date(now.getTime() - 3_600_000);
    await align([
      ["sites", "records"],
      ["prices", "offers"],
      ["states", "readings"],
    ]);
    await set("sites", { ...accepted(1, now), ...until("records", "2030-01-01") });
    await set("states", { ...accepted(2, hourAgo), ...until("readings", "2030-01-02") });
    await align([["all", "records", "offers", "readings"]]);
    // Nobody accepted the prices. That something was accepted is known all the same.
    expect(await taken()).toEqual({ accepted_at: null, accepted_attempt: null, cadence_sec: 300 });

    await db.sql`DELETE FROM conditions.source_endpoint WHERE source_id = 'moved'`;
    await align([
      ["sites", "records"],
      ["prices", "offers"],
      ["states", "readings"],
    ]);
    await set("sites", { ...accepted(1, now), ...until("records", "2030-01-01") });
    await set("prices", { ...accepted(3, now), ...until("offers", "2030-01-01") });
    await set("states", { ...accepted(2, hourAgo), ...until("readings", "2030-01-02") });
    await align([["all", "records", "offers", "readings"]]);
    expect(await taken()).toEqual({
      accepted_at: hourAgo,
      accepted_attempt: "2",
      cadence_sec: 300,
    });
    // One that said nothing before brings no acceptance of its own that could be missing.
    await align([["all", "records", "offers", "readings"], ["beside"]]);
    await align([["beside", "records", "offers", "readings"]]);
    expect(
      await db.sql`SELECT role, accepted_at FROM conditions.source_endpoint WHERE source_id = 'moved'`,
    ).toEqual([{ role: "beside", accepted_at: hourAgo }]);
  });

  it("start the asking anew where something else is asked, and keep what stands", async () => {
    const attempt = await accept(IRVE, { answered: ["main"], bodies: ["main"] });
    await set("main", { requested_at: "2027-01-01T00:00:00Z", failures: 2 });
    const before = await stands();
    expect((await rows())["main"]).toMatchObject({ answer_attempt: String(attempt), failures: 2 });
    await admitted(permitAcquisition(readAs(IRVE, { publisher: 2 })));
    expect((await rows())["main"]).toMatchObject({
      answer_attempt: null,
      requested_at: null,
      failures: 0,
    });
    expect(await stands()).toEqual(before);
  });

  it("are refused to a poll that has none", async () => {
    const permit = await admitted(IRVE);
    await db.sql`DELETE FROM conditions.source_endpoint WHERE role = 'tariffs'`;
    const poll = () =>
      db.sql.begin((tx) =>
        settleEndpoints(tx, permit, { heard: heardWhole(IRVE), networkValidated: true }),
      );
    await expect(poll()).rejects.toThrow(/no account of its endpoints tariffs/);
    await db.sql`DELETE FROM conditions.source_endpoint`;
    await expect(poll()).rejects.toThrow(/no account of its endpoints/);
  });
});

describe("what a poll settles of them", () => {
  it("moves each part by the endpoints that were accepted for it", async () => {
    await accept(IRVE);
    const all = await minutesLeft();
    expect(all).toMatchObject({ readings: 40 });
    await db.sql`UPDATE conditions.source_endpoint SET readings_until = readings_until - interval '5 min',
      records_until = records_until - interval '5 min', offers_until = offers_until - interval '5 min'`;
    await settle(IRVE, { parts: { readings: ["status"], offers: [], records: [] } });
    expect(await minutesLeft()).toEqual({
      readings: all["readings"],
      offers: Number(all["offers"]) - 5,
      records: Number(all["records"]) - 5,
    });
  });

  it("gives what was published without an acceptance an hour, and only until there is one", async () => {
    await settle(IRVE);
    expect(await minutesLeft()).toEqual({ readings: 30, offers: 60, records: 60 });
    expect((await rows())["main"]!.accepted_attempt).toBeNull();
    // A poll nobody answered does not stretch it.
    await db.sql`UPDATE conditions.source_endpoint SET records_until = now() + interval '20 min'
      WHERE records_until IS NOT NULL`;
    await settle(IRVE, {}, { networkValidated: false });
    expect(await minutesLeft()).toMatchObject({ records: 20 });
    // The register is accepted alone: nobody has said how things are, nor at what price.
    await settle(IRVE, { parts: { readings: [], offers: [], records: ["main"] } });
    expect(await minutesLeft()).toMatchObject({ readings: "never", offers: "never" });
    expect(Number((await minutesLeft())["records"])).toBeGreaterThan((2 * DAY) / 60);
  });

  it("does not bring back what the sweep ended unless it was written again", async () => {
    await accept(IRVE);
    await set("main", { ended: ["records"], records_until: "2027-01-01T00:00:00Z" });
    await accept(IRVE);
    expect((await rows())["main"]).toMatchObject({
      ended: ["records"],
      records_until: "2027-01-01 00:00:00+00",
    });
    await accept(IRVE, {}, ["records"]);
    expect((await rows())["main"]).toMatchObject({ ended: [] });
    expect(Number((await minutesLeft())["records"])).toBeGreaterThan(DAY / 60);
  });

  // The poll hears from one of the two endpoints that state the prices.
  const priced = async (read: string[]) => {
    await accept(mobidata);
    const before = { ended: ["offers"], offers_until: "2027-01-01T00:00:00Z" };
    for (const role of ["tariffs", "associations"]) await set(role, before);
    await settle(
      mobidata,
      { read, parts: { readings: [], offers: ["tariffs"], records: [] } },
      { wrote: ["offers", "records"] },
    );
    return rows(mobidata.id);
  };

  it("keeps a part ended for an endpoint whose answer was not among what was written", async () => {
    const { tariffs, associations } = await priced(["tariffs"]);
    expect(tariffs!.ended).toEqual([]);
    expect(associations!.ended).toEqual(["offers"]);
    // It answers that nothing changed since. Its prices are still gone.
    await accept(mobidata, { read: ["tariffs", "associations"] });
    expect((await minutesLeft(mobidata.id))["offers"]).toBeLessThan(0);
    await accept(mobidata, { read: ["tariffs", "associations"] }, ["offers"]);
    expect((await rows(mobidata.id))["associations"]!.ended).toEqual([]);
    expect((await minutesLeft(mobidata.id))["offers"]).toBeGreaterThan(0);
  });

  it("takes a part back from the sweep where the held answer of an endpoint was written again", async () => {
    const { tariffs, associations } = await priced(["tariffs", "associations"]);
    expect([tariffs!.ended, associations!.ended]).toEqual([[], []]);
    // It stands from the next word of that endpoint on, and not before.
    expect((await minutesLeft(mobidata.id))["offers"]).toBeLessThan(0);
    await accept(mobidata);
    expect((await minutesLeft(mobidata.id))["offers"]).toBeGreaterThan(0);
  });

  it("counts an answer as answered, and a body as the accepted one, apart", async () => {
    const first = await accept(IRVE, { answered: ["main"], bodies: ["main"] });
    await set("main", { failures: 3 });
    const second = await accept(IRVE, { answered: ["main"] });
    expect((await rows())["main"]).toMatchObject({
      failures: 0,
      answer_attempt: String(first),
      accepted_attempt: String(second),
    });
  });
});

it("are told apart in the status of their feed: accepted, until when, and asked next", async () => {
  const status = async () => {
    const lines = (await readEndpointStatus(db.sql, [IRVE])).get(IRVE.id) ?? [];
    return Object.fromEntries(lines.map(({ endpoint, ...line }) => [endpoint, line]));
  };
  expect(await status()).toEqual({});
  await admitted(IRVE);
  // Nobody asked for anything yet, and nothing stands.
  expect(await status()).toEqual({ main: {}, status: {}, tariffs: {} });
  await accept(IRVE, { answered: ["main", "status"] });
  const asked = new Date(Date.now() - 60_000);
  await askedAt(db.sql, IRVE, { main: asked, status: asked });
  await set("status", { failures: 1 });
  const { main, status: states, tariffs } = await status();
  const stored = await rows();
  expect(Date.parse(main!.standsUntil!)).toBe(Date.parse(stored["main"]!.records_until!));
  expect(Date.parse(main!.acceptedAt!)).toBeGreaterThan(asked.getTime());
  // A tick may come ten seconds early.
  const next = (line: typeof main) =>
    (Date.parse(line!.nextRequestAt!) - asked.getTime()) / 1000 + 10;
  expect(next(main)).toBe(IRVE.endpoints["main"]!.cadenceSec);
  // Nothing came of its last request, so it is tried again with the next tick.
  expect(next(states)).toBe(IRVE.cadenceSec);
  expect(tariffs!.nextRequestAt).toBeUndefined();
});

/**
 * A publisher that never lists all there is: each of its polls publishes, and none is accepted.
 * What it published is shown for the least time there is. Everybody who asks for an
 * acceptance goes on waiting, and has one with the first poll that is accepted.
 */
describe("a source that publishes before anything of it is accepted", () => {
  // Its records stand for two of its intervals, and ten minutes for a longer poll.
  const SLOW = permitAcquisition(
    withSettings(repoFeed("de-autobahn-events"), { ...DEFAULT_SETTINGS, cadence: { main: 7200 } }),
  );
  const poll = (outcome: "partial" | "changed") =>
    recordPoll(
      db.sql,
      SLOW,
      {
        freshnessWindowSec: SLOW.freshnessWindowSec,
        outcome,
        networkValidated: true,
      },
      scheduleOf(SLOW),
    );
  beforeEach(async () => {
    const now = new Date();
    await syncSources(db.sql, [SLOW]);
    await approveFeed(db.sql, SLOW);
    const draft = situationDraft("closed", {
      validity: { status: "active", start: new Date(now.getTime() - 3_600_000).toISOString() },
      freshness: { fetchedAt: now.toISOString() },
    });
    await writeSituations(db.sql, SLOW.id, [draft], now.toISOString(), false);
    await poll("partial");
  });
  /** How many of its records the public reads, and how many the sweep has just ended. */
  const later = async (minutes: number) => {
    await age(db.sql, SLOW.id, minutes);
    const api = Fastify();
    onTestFinished(() => api.close());
    registerApiRoutes(api, db.sql, { registry });
    const response = await api.inject(`/situations?source=${SLOW.id}`);
    expect(response.statusCode, response.body).toBe(200);
    const { orphaned } = await sweepNow(db.sql);
    return { read: response.json().records.length as number, orphaned };
  };

  it("is swept an hour after its last answer, and by its interval once it is accepted", async () => {
    expect(await later(59)).toEqual({ read: 1, orphaned: 0 });
    await poll("partial");
    expect(await later(59)).toEqual({ read: 1, orphaned: 0 });
    await poll("changed");
    expect(await later(249)).toEqual({ read: 1, orphaned: 0 });
    expect(await later(2)).toEqual({ read: 0, orphaned: 1 });
  });

  it("is swept where its publisher was not heard again", async () => {
    await recordPoll(db.sql, SLOW, {
      freshnessWindowSec: SLOW.freshnessWindowSec,
      outcome: "failed",
      error: "down",
    });
    expect(await later(61)).toEqual({ read: 0, orphaned: 1 });
  });

  it("tells a peer no end of its records before there is one", async () => {
    await expect(exported(db.sql, SLOW.id)).rejects.toThrow("no evidence");
    await poll("changed");
    const { recordsUntil } = await exported(db.sql, SLOW.id);
    expect(Math.round((recordsUntil - Date.now()) / 60_000)).toBe(250);
  });

  it("keeps a restored archive and a peer's records until then", async () => {
    const { sql } = db;
    await sql`INSERT INTO conditions.instance_recovery
      (origin, exported_at, exported_revision, restored_at, resumed_at)
      VALUES ('database', now() - interval '1 day', 1, now(), now())`;
    await sql`INSERT INTO conditions.source_authority
      (source_id, logical_id, origin, generation, shown_origin, shown_generation, chosen_at, chosen_by)
      VALUES (${SLOW.id}, ${SLOW.id}, NULL, 2, 'peer', 1, now(), 'test')`;
    const state = async () => {
      const [row] = await sql<{ peer: boolean }[]>`
        SELECT conditions.source_is_received(${SLOW.id}) AS peer`;
      return { archive: await archiveReadiness(sql), peer: row!.peer };
    };
    await poll("partial");
    expect(await state()).toEqual({ archive: "waiting", peer: true });
    await poll("changed");
    expect(await state()).toEqual({ archive: "ready", peer: false });
  });
});

it("takes the rows last, so a change that holds the approvals never waits for a poll's end", async () => {
  const { sql } = db;
  const permit = await admittedOnly(IRVE);
  const change = await sql.reserve();
  const other = await sql.reserve();
  try {
    await change`BEGIN`;
    await change`SELECT 1 FROM conditions.source_approval ORDER BY source_id FOR UPDATE`;
    const end = sql.begin((tx) =>
      guardEffects(tx, permit, {
        ...NOTHING_PUBLISHED,
        outcome: "validated_unchanged",
        networkValidated: true,
        durationMs: 1,
        error: null,
        heard: heardWhole(IRVE),
      }),
    );
    await expect
      .poll(async () => {
        const [row] = await other<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return row?.n;
      })
      .toBe(1);
    // The change, or a sweep, may have them now.
    await change`SELECT 1 FROM conditions.source_endpoint ORDER BY role FOR UPDATE NOWAIT`;
    await change`COMMIT`;
    await end;
    expect((await rows())["main"]).toMatchObject({ accepted_attempt: String(permit.attemptId) });
  } finally {
    change.release();
    other.release();
  }
}, 30_000);
