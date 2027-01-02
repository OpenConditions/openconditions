import { once } from "node:events";
import { ChecksAnswer, CurrentPage, heldGrants } from "@openconditions/federation";
import { expect, it } from "vitest";
import {
  introduce,
  Network,
  prepare,
  publishCatalogue,
  registry,
  start,
} from "../../services/federation/src/__tests__/service-fixtures.integration.js";
import { runSource } from "../../services/ingest/src/__tests__/helpers/authority.js";
import { repoFeed } from "../../services/ingest/src/__tests__/helpers/catalog.js";
import { acceptedAt } from "../../services/ingest/src/__tests__/helpers/endpoint-account.js";
import { recordApi } from "../../services/ingest/src/__tests__/helpers/record-api.js";
import { closeImporters } from "../../services/ingest/src/importers/installed.js";
import { createRoleState } from "../../services/ingest/src/pipeline/run.js";

const A = "a.example.org";
const B = "b.example.org";
const SOURCE = "eu-meteoalarm-alerts";
const CANCEL_AT = 6;
const identifier = (n: number) => `2.49.0.1.372.0.${n}`;

function warnings(at: (sec: number) => string, poll: number) {
  const cap = { sender: "alerts@example.org", sent: at(0), scope: "Public", status: "Actual" };
  const alert = (n: number, event: string, end: number) => ({
    ...cap,
    identifier: identifier(n),
    msgType: "Alert",
    info: [
      {
        language: "en-GB",
        category: ["Met"],
        event,
        urgency: "Expected",
        severity: "Moderate",
        certainty: "Likely",
        effective: at(0),
        expires: at(end),
        area: [
          { areaDesc: "Dublin", polygon: ["53.3,-6.3 53.3,-6.2 53.4,-6.2 53.4,-6.3 53.3,-6.3"] },
        ],
      },
    ],
  });
  const cancel = {
    ...cap,
    identifier: identifier(4),
    sent: at(CANCEL_AT * 120),
    msgType: "Cancel",
    references: `${cap.sender},${identifier(2)},${cap.sent}`,
  };
  const entries = [
    alert(1, "Wind", 3600),
    alert(2, "Rain", 3600),
    ...(poll === 0 ? [alert(3, "Fog", 90)] : []),
    ...(poll >= CANCEL_AT ? [cancel] : []),
  ];
  return JSON.stringify({ warnings: entries.map((alert) => ({ alert })) });
}

/** How long a warning is served after the answer that stated it. */
const SERVED_SEC = 300;

it("renews MeteoAlarm from dispatch through signed checks without borrowing time from the next poll", async ({
  onTestFinished,
}) => {
  const net = new Network();
  const [pa, pb] = await Promise.all([prepare(A), prepare(B)]);
  const base = Date.now();
  const at = (sec: number) => new Date(base + sec * 1000).toISOString();
  let elapsed = 0;
  const clock = { now: () => at(elapsed) };
  const a = await start(net, pa, [{ id: B, key: pb.key }], clock);
  onTestFinished(() => a.close());
  const b = await start(net, pb, [{ id: A, key: pa.key }], clock);
  onTestFinished(() => b.close());
  const local = await recordApi(a.sql, () => new Date(clock.now()));
  onTestFinished(() => local.close());
  const remote = await recordApi(b.sql, () => new Date(clock.now()));
  onTestFinished(() => remote.close());
  onTestFinished(closeImporters);

  const catalogue = repoFeed(SOURCE);
  const alerts = catalogue.endpoints["alerts"]!;
  // Keep the catalogue's fan-out path with one issuing country and one quiet one.
  const feed = {
    ...catalogue,
    endpoints: {
      ...catalogue.endpoints,
      alerts: {
        ...alerts,
        urls: alerts.urls!.filter((url) => /\/feeds-(ireland|france)$/.test(url)),
      },
    },
  };
  await publishCatalogue(a, { [SOURCE]: { country: undefined, ...feed } }, [SOURCE]);
  await introduce(net, [a, b]);
  const peer = [...b.peers.forExchange("all")][0]!;
  const pull = b.pull(A, [{ selection: { source: SOURCE, coverage: { situation: "current" } } }]);
  const roles = createRoleState();
  const dispatch = (i: number) => 120 * i;
  const completion = (i: number) => dispatch(i) + [1, 4, 0][i % 3]!;
  const publish = async (i: number) => {
    const attempt = at(dispatch(i));
    const result = await runSource(feed, {
      sql: a.sql,
      roles,
      scheduled: true,
      now: () => attempt,
      model: { registry, instanceId: A },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/feeds-ireland")) return new Response(warnings(at, i));
        if (url.endsWith("/feeds-france")) return new Response('{"warnings":[]}');
        return new Response('{"type":"FeatureCollection","features":[]}');
      },
    });
    expect(result.error).toBeUndefined();
    // Only advance the database completion clock, and only if this attempt
    // really won acceptance. The reader and the writer own all record times.
    elapsed = completion(i);
    const accepted = await a.sql`
      SELECT DISTINCT e.cadence_sec, p.id FROM conditions.source_endpoint e
        JOIN conditions.source_poll_attempt p ON p.id = e.accepted_attempt AND p.source = e.source_id
       WHERE e.source_id = ${SOURCE} AND e.confirms AND p.attempted_at = ${attempt}`;
    expect(accepted).toMatchObject([{ cadence_sec: 120 }]);
    await acceptedAt(a.sql, SOURCE, Number(accepted[0]!["id"]), clock.now());
  };

  const expected = (i: number) => {
    const expiry = dispatch(i) + SERVED_SEC;
    const ids = i < CANCEL_AT ? [1, 2, 3] : [1];
    return ids.flatMap((id) => {
      const end = id === 3 ? 90 : expiry;
      return elapsed < end
        ? [{ id: `oc:situation:${SOURCE}:${identifier(id)}`, expires_at: new Date(at(end)) }]
        : [];
    });
  };
  const visible = async (published: number, received = published) => {
    const localRows = await a.sql`
      SELECT id, expires_at FROM conditions.situation WHERE source_id = ${SOURCE}
        AND tombstoned_at IS NULL AND expires_at > ${clock.now()} ORDER BY id`;
    const peerRows = await b.sql`
      SELECT id, expires_at FROM conditions.peer_situations(${clock.now()}) ORDER BY id`;
    expect(localRows).toEqual(expected(published));
    expect(peerRows).toEqual(expected(received));
    for (const [api, i] of [
      [local, published],
      [remote, received],
    ] as const) {
      const res = await api.inject({ method: "GET", url: `/situations?source=${SOURCE}` });
      expect(res.statusCode).toBe(200);
      const { records } = res.json<{
        records: { id: string; freshness: { expiresAt: string } }[];
      }>();
      expect(
        records
          .map(({ id, freshness }) => ({ id, expires_at: new Date(freshness.expiresAt) }))
          .sort((x, y) => x.id.localeCompare(y.id)),
      ).toEqual(expected(i));
    }
  };

  let due = 0;
  for (let i = 0; i < 10; i++) {
    pull.deps.random = () => (i % 3) / 2;
    if (i && due < completion(i)) {
      // The first scheduled check just missed a four-second poll.
      elapsed = due;
      const wait = await pull.round(peer);
      // A quarter of the interval and the jitter: the warnings stand for long enough after it.
      expect(wait).toBeGreaterThanOrEqual(30_000);
      expect(wait).toBeLessThanOrEqual(32_000);
      await visible(i - 1);
      due += wait / 1000;
    }
    await publish(i);
    if (i) {
      await visible(i, i - 1);
      elapsed = due;
    }
    if (i === 4) {
      // Lose the answer to the retry. Wait for the service's own request
      // timeout before advancing the two clocks by the time it took.
      let reason: unknown;
      pull.deps.controlFetch = async (url, init) => {
        await pull.deps.fetchImpl(url, init);
        const signal = init!.signal!;
        if (!signal.aborted) await once(signal, "abort");
        reason = signal.reason;
        elapsed += 2;
        throw reason;
      };
      const wait = await pull.round(peer);
      delete pull.deps.controlFetch;
      expect(reason).toMatchObject({ name: "TimeoutError" });
      expect(wait).toBe(2000);
      await visible(i, i - 1);
      elapsed += wait / 1000;
    }
    const wait = await pull.round(peer);
    due = elapsed + wait / 1000;
    expect(due, b.log.join("\n")).toBe(dispatch(i + 1) + 3 + (i % 3));
    const evidence = {
      pollStartedAt: at(dispatch(i)),
      polledAt: at(completion(i)),
      cadenceSec: 120,
    };
    const check = net.seen.findLast((message) => message.path === "/peer/checks");
    expect(ChecksAnswer.parse(JSON.parse(check!.body)).results[0]?.evidence).toMatchObject(
      evidence,
    );
    const pages = net
      .take(B, A, "/peer/current")
      .map(({ body }) => CurrentPage.parse(JSON.parse(body)));
    expect(pages.at(-1)?.evidence).toMatchObject(evidence);
    if (i === 2) {
      expect(
        pages
          .flatMap((p) => p.intervals.flatMap((part) => part.renewals ?? []))
          .flatMap((group) => group.at),
      ).toHaveLength(2);
    }
    expect(await heldGrants(b.sql, A, { now: clock.now() })).toMatchObject([
      { state: "current", deadline_at: new Date(at(dispatch(i) + SERVED_SEC)) },
    ]);
    await visible(i);
    if (i === 0) {
      elapsed = 89.999;
      await visible(i);
      elapsed = 90;
      await visible(i);
    }
  }
  // With no further publication, no unchanged check extends a warning or ends it early.
  while (due < dispatch(9) + SERVED_SEC) {
    elapsed = due;
    due += (await pull.round(peer)) / 1000;
    await visible(9);
  }
  elapsed = dispatch(9) + SERVED_SEC - 0.001;
  await visible(9);
  elapsed = dispatch(9) + SERVED_SEC;
  await visible(9);
}, 120_000);
