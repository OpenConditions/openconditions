/**
 * One scheduled worker of a feed over a real database, with the clock its requests
 * go by, and the deadlines of its source on PostgreSQL's own clock. Test-only.
 */
import { randomUUID } from "node:crypto";
import { SecretsKey } from "@openconditions/core/server";
import {
  PROTOCOL_VERSION,
  type PublisherContext,
  readCurrentPage,
  requestGrants,
} from "@openconditions/federation";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { sweepRecords } from "@openconditions/storage";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import type postgres from "postgres";
import { onTestFinished } from "vitest";
import type { PermittedFeed } from "../../acquisition/permit.js";
import type { StorageGuard } from "../../capacity/guard.js";
import { FeedJob } from "../../feed-job.js";
import { FeedStatusStore } from "../../feed-status.js";
import { type RunDeps, type RunResult, runSource } from "../../pipeline/run.js";
import { testAuthority } from "./authority.js";
import { sameEnds } from "./endpoint-account.js";

const model = { registry: productionRegistry(), instanceId: "test.local" };

export async function scheduledWorker(
  sql: postgres.Sql,
  feed: PermittedFeed,
  options: {
    start: number;
    /** Answers a request for a role at the worker's clock, which it may move on. */
    answer: (
      role: string,
      request: { etag: string | null; now: number; url: URL; wait: (ms: number) => void },
    ) => Response;
    storage?: StorageGuard;
    /** Throws where there is no room for what a decode writes. */
    room?: RunDeps["room"];
    /** Where the process keeps the answers of slower endpoints for its next start. */
    volume?: string;
  },
) {
  let now = options.start;
  let result: RunResult | undefined;
  const asked: string[] = [];
  const roleOf = (url: URL) => {
    const roles = Object.entries(feed.endpoints).filter(([, endpoint]) =>
      [endpoint.url ?? [], endpoint.urls ?? []]
        .flat()
        .some((address) => new URL(address).pathname === url.pathname),
    );
    // A role of changes asks the address of its list, from an instant on.
    const since = (param: string | undefined) => param !== undefined && url.searchParams.has(param);
    const changes = roles.find(([, { changesSince }]) => since(changesSince?.param));
    const [role] = changes ?? roles.find(([, { changesSince }]) => !changesSince)!;
    return role;
  };
  const job = new FeedJob(feed, {
    sql,
    statusStore: new FeedStatusStore(),
    deps: {
      sql,
      authority: await testAuthority(sql),
      fetchState: createFetchState(),
      ...(options.storage ? { storage: options.storage } : {}),
      ...(options.room ? { room: options.room } : {}),
      now: () => new Date(now).toISOString(),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      model,
      fetch: (async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const role = roleOf(url);
        const etag = new Headers(init?.headers).get("if-none-match");
        asked.push(etag ? `${role}?` : role);
        const wait = (ms: number) => {
          now += ms;
        };
        return options.answer(role, { etag, now, url, wait });
      }) as typeof fetch,
    },
    runSource: async (source, deps) => {
      result = await runSource(source, deps);
      return result;
    },
    ...(options.volume
      ? {
          keepsAnswers: true as const,
          env: { ...process.env, OPENCONDITIONS_RAW_DIR: options.volume },
        }
      : {}),
  });
  onTestFinished(() => job.stop());
  return {
    job,
    /** What the last poll asked for; `?` where it named a validator. */
    asked,
    async tick(minute: number): Promise<RunResult> {
      now = options.start + minute * 60_000;
      result = undefined;
      asked.length = 0;
      await job.trigger();
      await sameEnds(sql);
      const polled = result as RunResult | undefined;
      if (polled === undefined) throw new Error("no scheduled result");
      return polled;
    },
  };
}

/** Moves every acceptance of a source into the past, as time passing does. */
export async function age(sql: postgres.Sql, source: string, minutes: number): Promise<void> {
  const past = sql`make_interval(mins => ${minutes})`;
  const ago = (name: string) => sql`${sql(name)} = CASE WHEN ${sql(name)} > '1971-01-01'
    THEN ${sql(name)} - ${past} ELSE ${sql(name)} END`;
  await sql.begin(async (tx) => {
    await ageStatus(tx, source, minutes);
    await tx`
      SELECT 1 FROM conditions.source_endpoint WHERE source_id = ${source} ORDER BY role FOR UPDATE`;
    await tx`
      UPDATE conditions.source_endpoint SET accepted_at = accepted_at - ${past},
        ${ago("readings_until")}, ${ago("offers_until")}, ${ago("records_until")}, ${ago("fresh_until")}
       WHERE source_id = ${source}`;
  });
}

const ageStatus = (sql: postgres.TransactionSql, source: string, minutes: number) => sql`
  UPDATE conditions.source_status SET
    accepted_finished_at = accepted_finished_at - make_interval(mins => ${minutes}),
    accepted_readings_at = accepted_readings_at - make_interval(mins => ${minutes}),
    accepted_records_at = accepted_records_at - make_interval(mins => ${minutes}),
    accepted_offers_at = accepted_offers_at - make_interval(mins => ${minutes}),
    accepted_inputs = (
      SELECT jsonb_object_agg(p.part, (
        SELECT jsonb_object_agg(i.role, i.accepted || jsonb_build_object(
                 'at', (i.accepted ->> 'at')::timestamptz - make_interval(mins => ${minutes})))
          FROM jsonb_each(p.inputs) AS i(role, accepted)))
        FROM jsonb_each(accepted_inputs) AS p(part, inputs))
   WHERE source = ${source}`;

/** How long each part of a source stands from now, in whole minutes; negative once it lapsed. */
export async function standing(sql: postgres.Sql, source: string) {
  const [row] = await sql<{ readings: number; offers: number; records: number }[]>`
    SELECT round(extract(epoch FROM readings_until - clock_timestamp()) / 60)::int AS readings,
           round(extract(epoch FROM offers_until - clock_timestamp()) / 60)::int AS offers,
           round(extract(epoch FROM records_until - clock_timestamp()) / 60)::int AS records
      FROM conditions.source_evidence WHERE source = ${source}`;
  return row!;
}

/** The five-minute sweep, as of now. */
export const sweepNow = (sql: postgres.Sql) =>
  sweepRecords(sql, {
    ...model,
    now: new Date().toISOString(),
    historyDays: 7,
  });

/** What a peer that asks for the source now is sent: its sites and offers, and how long they stand. */
export async function exported(sql: postgres.Sql, source: string) {
  const publisher: PublisherContext = {
    sql,
    key: SecretsKey.parse(TEST_SECRETS_KEY),
    origin: "publisher.example.org",
    now: () => new Date().toISOString(),
    offerTo: () => ({}),
  };
  const peer = "peer.example.org";
  const { results } = await requestGrants(publisher, peer, [
    { source, coverage: { feature: "current", offer: "current" } },
  ]);
  const [answer] = results;
  if (!answer || !("granted" in answer)) throw new Error(JSON.stringify(answer));
  const { grant, generation, epoch } = answer.granted;
  const page = await readCurrentPage(publisher, peer, {
    type: "CurrentRequest",
    protocol: PROTOCOL_VERSION,
    origin: peer,
    audience: publisher.origin,
    grant,
    generation,
    epoch,
    walk: randomUUID(),
    page: 1,
  });
  if (!page.ok) throw new Error(JSON.stringify(page.refusal));
  const { evidence, intervals } = page.value.page;
  if (evidence === null) throw new Error("no evidence");
  return {
    recordsUntil: Date.parse(evidence.recordsUntil),
    offersUntil: Date.parse(evidence.offersUntil),
    ids: intervals
      .flatMap(({ items }) => items.map(({ record }) => (record as { id: string }).id))
      .sort(),
  };
}
