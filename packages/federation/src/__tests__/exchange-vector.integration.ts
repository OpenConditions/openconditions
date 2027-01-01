/**
 * One whole conversation between a publisher and a subscriber, as the test
 * vectors tell it: made by the publisher's own code, taken by the receiver's,
 * and written down with what the receiver showed after every answer. Test-only.
 */
import { publishSources, tombstoneRecords } from "@openconditions/storage";
import type { Selection } from "../contract/index.js";
import { ensureJournalEpoch } from "../journal.js";
import { PAGE_BUDGET } from "../publish/index.js";
import { landPushedPage, reclaimReceived } from "../receive/index.js";
import {
  A,
  B,
  type Clock,
  closure,
  EVENTS,
  Exchange,
  FLOW,
  type Instance,
  poll,
  publishCatalogue,
  publisherOf,
  type Rec,
  receiverOf,
  registry,
  site,
  speed,
} from "./pull-fixtures.integration.js";

export const START = "2026-10-01T10:00:00.000Z";

/** What the subscriber shows after a step, and until when if nothing more is heard. */
interface Held {
  source: string;
  class: string;
  id: string;
  /** What changes of it: its headline or its value. */
  says: string | number | null;
  until: string;
}

interface Step {
  name: string;
  /** The clock of both. */
  at: string;
  /** With a request: what was answered, and under which HTTP status. */
  request?: Rec;
  status?: 200 | 409;
  answer?: Rec;
  /** What arrived at the subscriber's inbox instead. */
  pushed?: Rec;
  holds: Held[];
  /** The ordered events kept, each with what it did. */
  events: [operation: string, id: string][];
}

export interface ExchangeVector {
  protocolVersion: string;
  note: string;
  publisher: string;
  subscriber: string;
  /** What the subscriber wants, for as long as it lasts. */
  selections: Selection[];
  steps: Step[];
}

const AMSTERDAM: [number, number, number, number] = [4.7, 52.2, 5.1, 52.5];
const SELECTIONS: Selection[] = [
  { source: EVENTS, coverage: { situation: "events" }, kinds: ["incident"], area: AMSTERDAM },
  {
    source: FLOW,
    coverage: { feature: "current", observation: "current" },
    properties: ["traffic.speed"],
  },
  { source: "nl-unknown", coverage: { situation: "current" } },
];

const roadworks: Rec = {
  kind: "roadworks",
  type: "works",
  planned: true,
  details: { kind: "roadworks", v: 1 },
};

/** Gives every random name and token a fixed one, in the order they are first said. */
function settle<T>(value: T): T {
  const names = new Map<string, string>();
  const given = (kind: "uuid" | "token", text: string) => {
    const known = names.get(text);
    if (known !== undefined) return known;
    const nth = names.size + 1;
    const name =
      kind === "uuid"
        ? `00000000-0000-4000-8000-${String(nth).padStart(12, "0")}`
        : `token-${String(nth).padStart(3, "0")}`;
    names.set(text, name);
    return name;
  };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const walk = (at: unknown, key?: string): unknown => {
    if (typeof at === "string") {
      if (UUID.test(at)) return given("uuid", at);
      return (key === "base" || key === "next") && at.length > 40 ? given("token", at) : at;
    }
    if (Array.isArray(at)) return at.map((item) => walk(item));
    if (at === null || typeof at !== "object") return at;
    return Object.fromEntries(Object.entries(at).map(([k, v]) => [k, walk(v, k)]));
  };
  return walk(value) as T;
}

export async function holds({ sql }: Instance, at: string, use = "display"): Promise<Held[]> {
  const rows = await sql<{ record: Rec; until: Date }[]>`
    SELECT record, expires_at AS until FROM conditions.peer_records(${at}, ${use})
    UNION ALL SELECT record, expires_at FROM conditions.peer_readings(${at}, ${use})`;
  return rows
    .map(({ record, until }) => ({
      source: (record["provenance"] as Rec)["sourceId"] as string,
      class: record["class"] as string,
      id: record["id"] as string,
      says:
        (record["headline"] as { text: string }[] | undefined)?.[0]?.text ??
        ((record["result"] as Rec | undefined)?.["value"] as number | undefined) ??
        null,
      until: until.toISOString(),
    }))
    .sort((x, y) => (x.id < y.id ? -1 : 1));
}

async function eventsOf({ sql }: Instance): Promise<[string, string][]> {
  const rows = await sql<{ operation: string; id: string }[]>`
    SELECT operation, record_id AS id FROM conditions.peer_event ORDER BY version, ordinal`;
  return rows.map(({ operation, id }) => [operation, id]);
}

/** Holds the conversation between two empty instances. */
export async function converse(a: Instance, b: Instance, clock: Clock): Promise<ExchangeVector> {
  const exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  const steps: Step[] = [];
  /** Does something, and writes down every answer it brought with what the subscriber shows from then on. */
  const tell = async (name: string, act: () => Promise<unknown>, rest: Partial<Step> = {}) => {
    const before = exchange.said.length;
    await act();
    const said = exchange.said.slice(before);
    const shown = { holds: await holds(b, clock.now), events: await eventsOf(b) };
    if (said.length > 1) throw new Error(`${name}: ${said.length} answers in one step`);
    steps.push({ name, at: clock.now, ...said[0], ...rest, ...shown });
  };
  const page =
    (source: string, items = PAGE_BUDGET.items) =>
    async () => {
      const { held, request, answer } = await exchange.fetchPage(source, { ...PAGE_BUDGET, items });
      if (!answer.ok) return;
      const landed = await exchange.land(held, request, answer.value);
      if (landed.status !== "landed" || landed.refused.length > 0) {
        throw new Error(JSON.stringify(landed));
      }
    };
  const until = (seconds: number) => new Date(Date.parse(START) + seconds * 1000).toISOString();
  const end = (local: string, reason: string) =>
    publishSources(a.sql, [EVENTS], (publication) =>
      tombstoneRecords(
        publication,
        EVENTS,
        "situation",
        [`oc:situation:${EVENTS}:${local}`],
        reason,
        {
          registry,
          now: clock.now,
        },
      ),
    );
  const report = async (...situations: [string, Rec?][]) => {
    await poll(a, EVENTS, clock.now, {
      situations: situations.map(([local, over]) => closure(local, clock.now, over)),
    });
    // The database dates an entry by its own clock.
    await a.sql`UPDATE conditions.federation_outbox SET created_at = ${clock.now}
      WHERE created_at > ${until(30 * 86_400)}`;
  };
  const measure = (value: number, at: string) =>
    poll(a, FLOW, clock.now, {
      features: [site("s1", clock.now), site("s2", clock.now, 4.95)],
      observations: [speed("s1", value, at)],
    });

  await publishCatalogue(a);
  // "late" and "fleeting" have lapsed by the first read, and are renewed afterwards.
  const first: [string, Rec?][] = [
    ["changes"],
    ["ends"],
    ["moves"],
    ["works", roadworks],
    ["elsewhere", { lon: 6 }],
    ["late", { expiresAt: until(30) }],
    ["fleeting", { expiresAt: until(30) }],
    ["renewed", { expiresAt: until(1200) }],
    ["erased"],
  ];
  await report(...first);
  await measure(80, clock.now);
  clock.advance(60);

  await tell("lists what the publisher offers", () => exchange.products());
  await tell("asks for two sources and one there is not", () => exchange.ask(SELECTIONS));
  await tell("checks both grants before reading anything", () => exchange.check());
  await tell("reads the first page of the situations", page(EVENTS, 3));
  await tell("reads the last page, and shows them", page(EVENTS, 3));
  await tell("reads what happened so far", () => exchange.events(EVENTS));
  await tell("reads sites and their readings", page(FLOW));

  clock.advance(60);
  await report(...first);
  await measure(80, START);
  await tell("learns from a check that all stands, and for longer", () => exchange.check());

  clock.advance(120);
  const changed: [string, Rec?] = [
    "changes",
    { headline: [{ lang: "en", text: "changes, and did" }] },
  ];
  const stays: [string, Rec?][] = [
    changed,
    ["works", roadworks],
    ["elsewhere", { lon: 6 }],
    ["late", { expiresAt: until(3000) }],
    ["renewed", { expiresAt: until(3600) }],
    ["erased"],
    ["new"],
  ];
  await report(...stays, ["moves"], ["fleeting", { expiresAt: until(3000) }]);
  await measure(95, clock.now);
  await tell("is told that both changed", () => exchange.check());
  await tell(
    "reads what changed, and learns of two records renewed that it never had",
    page(EVENTS),
  );
  await tell("checks without a base while it lacks them", () => exchange.check());
  // One of them ends before it is asked for.
  await report(...stays, ["moves"]);
  await tell("asks for them by position, and one is gone", page(EVENTS));
  await tell("reads the changes as events", () => exchange.events(EVENTS));
  await tell("reads the new speed", page(FLOW));

  // What left the area is no end the publisher can tell of, so it states the stretch whole.
  clock.advance(120);
  const later: [string, Rec?][] = [...stays, ["moves", { lon: 6 }]];
  await report(...later);
  await tell("reads a stretch stated whole, from which a record has left", page(EVENTS));
  await tell("reads that it left", () => exchange.events(EVENTS));

  clock.advance(60);
  const pushedEntries = async (...ids: string[]) => {
    const rows = await a.sql<Rec[]>`
      SELECT o.seq::int AS seq, o.source_id AS "sourceId", p.epoch::text AS "sourceEpoch",
             o.version::int AS version, o.ordinal, o.position::int AS position, o.operation,
             o.record_class AS "recordClass", o.record_id AS "recordId",
             o.snapshot ->> 'canonicalId' AS "canonicalId", o.kind, o.domain,
             o.snapshot ->> 'recordedAt' AS "createdAt", o.snapshot AS record
        FROM conditions.federation_outbox o JOIN conditions.source_publication p USING (source_id)
       WHERE o.operation = 'create' AND o.record_id = ANY(${ids.map((id) => `oc:situation:${EVENTS}:${id}`)}::text[])
       ORDER BY o.version, o.ordinal`;
    return {
      type: "OrderedCollectionPage",
      partOf: `https://${A}/peer/outbox`,
      highWaterMark: "7316.44",
      epoch: await historyOf(a),
      orderedItems: rows.map((row, i) => ({ ...row, seq: 43 + i, txid: "7316" })),
    };
  };
  await report(...later, ["pushed"]);
  const push = await pushedEntries("ends", "pushed");
  await tell(
    "takes a pushed record early, and no creation of what has ended",
    () => landPushedPage(exchange.receiver, A, push),
    { pushed: JSON.parse(JSON.stringify(push)) as Rec },
  );

  await end("erased", "rights_revoked");
  await tell("is told of an erasure", () => exchange.check());
  await tell("reads which place was erased", () => exchange.controls(EVENTS).then(() => undefined));

  await tell("reads the source as it is without it", page(EVENTS));

  clock.advance(3601);
  await tell("hears nothing for an hour, and shows nothing any more", async () => undefined);

  await ensureJournalEpoch(a.sql, {
    now: clock.advance(60),
    identity: { databaseOid: "1", systemIdentifier: "1" },
  });
  await report(changed, ["after"]);
  await measure(70, clock.now);
  await tell(
    "is refused under a history the publisher has no more, and keeps nothing of it",
    async () => {
      await page(EVENTS)();
      await reclaimReceived(b.sql, { now: clock.now });
    },
  );
  await tell("asks for everything again", () => exchange.ask(SELECTIONS));
  await tell("reads the situations of the new history", page(EVENTS));

  await publishCatalogue(a, { [EVENTS]: { restricted: true } });
  await tell("learns that the rights are gone, and deletes what it had", () => exchange.check());

  return settle({
    protocolVersion: "0.4",
    note:
      "One conversation between a publisher and a subscriber. Send each request in turn, take the answer, " +
      "and show what the step holds. UUIDs and tokens are stand-ins: compare them, and read nothing into them.",
    publisher: A,
    subscriber: B,
    selections: SELECTIONS,
    steps,
  });
}

const historyOf = async ({ sql }: Instance): Promise<string> => {
  const [row] = await sql<{ epoch: string }[]>`
    SELECT epoch::text AS epoch FROM conditions.federation_journal`;
  return row?.epoch ?? "";
};
