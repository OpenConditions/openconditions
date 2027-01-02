import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildRegistry } from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import { requestRawPurges, syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { qualifications } from "../capacity/trials.js";
import { slotOf } from "../domains.js";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { testImporters } from "./helpers/importers.js";
import { bulletinOf, SMN_WINDOW } from "./helpers/smn.js";
import { testStorage } from "./helpers/storage.js";

const dir = new URL("../../../../packages/hazards/src/__tests__/fixtures/smn/", import.meta.url);
const cap = readFileSync(new URL("cap-1.xml", dir), "utf8");
const id = /<identifier>(.*?)<\/identifier>/.exec(cap)![1]!;
const sent = /<sent>(.*?)<\/sent>/.exec(cap)![1]!;
const url = "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_test.xml";
const feed = repoFeed("ar-smn-alerts");
const BUDGET_MS = slotOf(feed).acquisition!.timeoutSec * 1000;
const registry = buildRegistry(productionModules);
let clock = "2026-11-07T15:48:00Z";
let app: ReturnType<typeof Fastify>;
const parser = testImporters();
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await syncSources(db.sql, [{ ...feed }]);
  app = Fastify();
  registerScope(app, "test-operator-token-351");
  registerApiRoutes(app, db.sql, { registry, now: () => new Date(clock), catalog: REPO_CATALOG });
  await app.ready();
});
afterAll(async () => {
  await parser.close();
  await app?.close();
  await db?.close();
});

async function pollSmn(
  source: typeof feed,
  fetch: typeof globalThis.fetch,
  now: () => string,
  limited = source === feed,
) {
  return runSource(source, {
    sql: db.sql,
    ...(limited ? { storage: await testStorage(db.sql) } : {}),
    fetch,
    now,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    model: { registry, instanceId: "test.local" },
    roles: createRoleState(),
    importers: parser,
  });
}

it("retains rolling messages across restart, applies cancel without info and refuses partial children", async () => {
  await db.sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
  let body = cap;
  const indexLinks = [url];
  let broken = false;

  const fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("AR.php"))
      return new Response(
        `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright>${indexLinks.map((link) => `<item><link>${link}</link></item>`).join("")}</channel></rss>`,
      );
    return broken ? new Response("failed", { status: 503 }) : new Response(body);
  }) as typeof globalThis.fetch;
  const tick = () => pollSmn(feed, fetch, () => clock);
  const live = () =>
    db.sql`SELECT id, ST_IsValid(geom) AS valid FROM conditions.situation WHERE source_id=${feed.id} AND tombstoned_at IS NULL`;
  broken = true;
  expect((await tick()).error).toBeDefined();
  broken = false;
  expect((await tick()).error).toMatch(/ended without a measurement .*HTTP 503.*begins by itself/);
  expect(await live()).toHaveLength(0);
  await db.sql`UPDATE conditions.storage_qualification SET retry_at=now() WHERE source_id=${feed.id}`;
  expect((await tick()).error).toBeUndefined();
  expect(parser.children().small).toHaveLength(1);
  expect(await live()).toHaveLength(1);
  expect((await live())[0]!.valid).toBe(true);
  const response = await app.inject({
    method: "GET",
    url: "/situations?domain=hazards&kind=alert",
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers["x-data-license"]).toContain("LicenseRef-CC-BY-2.5-AR");
  expect(response.body).toContain("Evitá salir");
  expect(response.body).toContain("normalizado por OpenConditions");
  expect(response.body).toContain(id);
  const sources = await app.inject({ method: "GET", url: "/sources" });
  expect(sources.body).toContain(feed.id);
  expect(sources.body).toContain("LicenseRef-CC-BY-2.5-AR");
  // Synthetic unrelated warning on the next rolling page cannot withdraw the first.
  body = cap.replace(id, `${id}.sibling`);
  expect((await tick()).error).toBeUndefined();
  expect(await live()).toHaveLength(2);
  const sample = () =>
    db.sql`SELECT measured_at FROM conditions.storage_qualification WHERE source_id=${feed.id}`;
  const successful = await sample();
  broken = true;
  expect((await tick()).error).toBeDefined();
  expect(await sample()).toEqual(successful);
  expect(await live()).toHaveLength(2);
  broken = false;
  // Synthetic CAP cancellation, intentionally no info block.
  body = cap
    .replace(id, `${id}.cancel`)
    .replace("<msgType>Update</msgType>", "<msgType>Cancel</msgType>")
    .replace(
      /<references>.*?<\/references>/s,
      `<references>smn@smn.gob.ar,${id},${sent}</references>`,
    )
    .replace(/<info>.*<\/info>/s, "");
  expect((await tick()).error).toBeUndefined();
  expect(await live()).toHaveLength(1);
  body = cap;
  expect((await tick()).error).toBeUndefined();
  expect(await live()).toHaveLength(1);
  clock = "2026-11-07T19:48:00Z";
  expect((await tick()).error).toBeUndefined();
  expect(await live()).toHaveLength(0);
});

it("measures a window whole although its reader withholds a cancellation of it", async () => {
  await db.sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
  const source = { ...feed, id: "ar-smn-cancel-alerts", requestLimits: undefined };
  await syncSources(db.sql, [source]);
  // What it cancels was published before this instance asked, so nobody knows it here.
  const cancel = cap
    .replace(id, `${id}.cancel`)
    .replace("<msgType>Update</msgType>", "<msgType>Cancel</msgType>")
    .replace(
      /<references>.*?<\/references>/s,
      `<references>smn@smn.gob.ar,an.earlier.message,${sent}</references>`,
    )
    .replace(/<info>.*<\/info>/s, "");
  const bodies: Record<string, string | undefined> = { "CAP_a.xml": cap, "CAP_b.xml": undefined };
  const asked: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const name = String(input).split("/").at(-1)!;
    asked.push(name);
    if (name === "AR.php")
      return new Response(
        `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright>${Object.keys(
          bodies,
        )
          .map((file) => `<item><link>${url.replace("CAP_test.xml", file)}</link></item>`)
          .join("")}</channel></rss>`,
      );
    const body = bodies[name];
    return body === undefined ? new Response("busy", { status: 503 }) : new Response(body);
  }) as typeof globalThis.fetch;
  const tick = (minute: number) =>
    pollSmn(
      source,
      fetch,
      () => new Date(Date.parse("2026-11-07T15:48:00Z") + minute * 60_000).toISOString(),
      true,
    );
  const trial = async () => (await qualifications(db.sql, [source.id])).get(source.id);

  // A message that did not come leaves the window unmeasured.
  expect((await tick(0)).error).toBeDefined();
  expect(await trial()).toMatchObject({ state: "failed", failures: 1 });
  await db.sql`UPDATE conditions.storage_qualification SET retry_at=now() WHERE source_id=${source.id}`;

  bodies["CAP_b.xml"] = cancel;
  expect((await tick(3)).outcome).toBe("partial");
  const [{ decision }] = (await db.sql`
    SELECT decision FROM conditions.bulletin_decision WHERE source_id=${source.id}`) as unknown as [
    { decision: object },
  ];
  expect(decision).toMatchObject({ withheld: 1, accepted: 1 });
  expect(await trial()).toMatchObject({ state: "qualified", failures: 0 });
  // So the warnings go on at their own interval.
  asked.length = 0;
  expect((await tick(6)).outcome).not.toBe("held");
  expect(asked).toContain("AR.php");
});

it("keeps the warnings it reads while the index lists kinds nobody reads, and says which", async () => {
  await db.sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
  const source = { ...feed, id: "ar-smn-mixed-alerts", requestLimits: undefined };
  await syncSources(db.sql, [source]);
  const others = [
    "http://forms.smn.gob.ar/feeds/CAP/oladecalor/87774_cap_es.xml",
    "https://ssl.smn.gob.ar/feeds/CAP/avisocortoplazo/2027_01_02_0127_cap_es.xml",
    "https://example.org/CAP_1.xml",
  ];
  let links = [url, ...others];
  const asked: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    asked.push(String(input));
    return new Response(
      String(input).endsWith("AR.php")
        ? `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright>${links.map((link) => `<item><link>${link}</link></item>`).join("")}</channel></rss>`
        : cap,
    );
  }) as typeof globalThis.fetch;
  const at = (minute: number) =>
    new Date(Date.parse("2026-11-07T15:48:00Z") + minute * 60_000).toISOString();
  const tick = (minute: number) => pollSmn(source, fetch, () => at(minute), true);
  const lacks =
    "3 of 4 listed warnings are left out: 1 heat warnings, 1 short-term warnings, 1 unreviewed under example.org";
  const status = async () =>
    (
      await db.sql`
      SELECT last_outcome, last_error, freshness_deadline FROM conditions.source_status
       WHERE source = ${source.id}`
    )[0]!;
  const decision = async () =>
    (
      await db.sql`SELECT decision FROM conditions.bulletin_decision WHERE source_id=${source.id}`
    )[0]!["decision"] as object;
  const live = () =>
    db.sql`SELECT id FROM conditions.situation WHERE source_id=${source.id} AND tombstoned_at IS NULL`;

  expect((await tick(0)).outcome).toBe("partial");
  expect(asked).toEqual([feed.endpoints["alerts"]!.url, url]);
  expect(await live()).toHaveLength(1);
  expect(await status()).toMatchObject({
    last_outcome: "partial",
    last_error: expect.stringContaining(lacks),
  });
  expect(await decision()).toMatchObject({ accepted: 1, lacks });
  // What was asked for came whole, so the trial of its storage ends and its warnings stay confirmed.
  expect((await qualifications(db.sql, [source.id])).get(source.id)).toMatchObject({
    state: "qualified",
  });
  const first = (await status())["freshness_deadline"] as Date;
  await tick(6);
  expect(((await status())["freshness_deadline"] as Date).getTime()).toBeGreaterThan(
    first.getTime(),
  );

  // Where nothing but those is left, the warning it read before stands until its own end.
  links = others.slice(0, 2);
  expect((await tick(9)).outcome).toBe("partial");
  expect(await live()).toHaveLength(1);
  expect(await decision()).toMatchObject({ lacks: expect.stringContaining("2 of 2") });

  links = [url];
  await tick(12);
  expect(await decision()).not.toHaveProperty("lacks");
  expect((await status())["last_error"]).not.toContain("left out");
});

it("seals the researched wind and duplicate-vertex Zonda polygons, then expires indexed Zonda", async () => {
  const source = { ...feed, id: "ar-smn-original-alerts" };
  const wind = readFileSync(new URL("wind-original.xml", dir));
  const zonda = readFileSync(new URL("zonda-original.xml", dir));
  let at = "2026-11-06T23:55:00Z";
  const paths = ["CAP_wind.xml", "CAP_zonda.xml"].map(
    (name) => `https://ssl.smn.gob.ar/feeds/CAP/xml_generados/${name}`,
  );
  const fetch = (async (input: string | URL | Request) =>
    String(input).endsWith("AR.php")
      ? new Response(
          `<rss version="2.0"><channel><lastBuildDate>${new Date(at).toUTCString()}</lastBuildDate><copyright>Licencia CC BY 4.0</copyright>${paths.map((link) => `<item><link>${link}</link></item>`).join("")}</channel></rss>`,
        )
      : new Response(String(input) === paths[0] ? wind : zonda)) as typeof globalThis.fetch;
  const tick = () => pollSmn(source, fetch, () => at);
  expect((await tick()).error).toBeUndefined();
  const rows =
    await db.sql`SELECT id, ST_IsValid(geom) AS valid, record FROM conditions.situation WHERE source_id=${source.id} AND tombstoned_at IS NULL`;
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.valid)).toBe(true);
  expect(JSON.stringify(rows)).toContain("2026-11-06T20:52:57-03:00");
  expect(JSON.stringify(rows)).toContain("2026-11-07T09:00:00-03:00");
  at = "2026-11-07T00:28:33Z";
  expect((await tick()).error).toBeUndefined();
  expect(
    await db.sql`SELECT id FROM conditions.situation WHERE source_id=${source.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(1);
});

it("refuses a stale durable window after another worker commits", async () => {
  const { checkWindow, openWindow, storeWindow } = await import("../pipeline/message-window.js");
  const source = { ...feed, id: "ar-smn-concurrency-alerts" };
  const now = "2026-11-07T15:48:00Z";
  const first = await openWindow(db.sql, source, SMN_WINDOW, [bulletinOf(Buffer.from(cap))], now);
  const stale = await openWindow(db.sql, source, SMN_WINDOW, [], now);
  await db.sql.begin(async (tx) => {
    await checkWindow(tx, source.id, first, now);
    await storeWindow(tx, source.id, first.messages, now);
  });
  await expect(db.sql.begin((tx) => checkWindow(tx, source.id, stale, now))).rejects.toThrow(
    "changed by another poll",
  );
});

it("retains both hazards, exact durable bytes and validators after a malformed secondary hazard", async () => {
  const conditionals: (string | null)[] = [];
  const source = { ...feed, id: "ar-smn-partial-alerts", requestLimits: undefined };
  const info = cap.match(/<info>.*<\/info>/s)![0]!;
  const original = cap.replace(
    "</alert>",
    info.replace("<severity>Moderate</severity>", "<severity>Severe</severity>") + "</alert>",
  );
  let body = original;
  let version = "v1";
  let elapsedClock: number | undefined;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    conditionals.push(new Headers(init?.headers).get("if-none-match"));
    if (elapsedClock !== undefined)
      // Together a little longer than the acquisition may take.
      elapsedClock += (String(input).endsWith("AR.php") ? 0.49 : 0.52) * BUDGET_MS;
    return new Response(
      String(input).endsWith("AR.php")
        ? `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright><item><link>${url}</link></item></channel></rss>`
        : body,
      { headers: { etag: version } },
    );
  }) as typeof globalThis.fetch;
  const tick = () => pollSmn(source, fetch, () => "2026-11-07T15:48:00Z");
  const live = () =>
    db.sql`SELECT id, record FROM conditions.situation WHERE source_id=${source.id} AND tombstoned_at IS NULL ORDER BY id`;
  const durable = () =>
    db.sql`SELECT identifier, body FROM conditions.bulletin_message WHERE source_id=${source.id} ORDER BY identifier, variant`;
  expect((await tick()).error).toBeUndefined();
  expect(parser.children().small).toHaveLength(1);
  const before = await live();
  expect(before).toHaveLength(2);
  const originals = await durable();
  expect(originals[0]!.body).toEqual(Buffer.from(original));
  expect(conditionals).toEqual([null, null]);
  body = original.replace("<severity>Severe</severity>", "<severity>INVALID</severity>");
  version = "v2";
  expect((await tick()).error).toBeDefined();
  expect(await live()).toEqual(before);
  expect(await durable()).toEqual(originals);
  expect((await tick()).error).toBeDefined();
  expect(conditionals).toEqual([null, null, "v1", "v1", "v1", "v1"]);
  body = original;
  elapsedClock = Date.parse("2026-11-07T15:48:00Z");
  const spy = vi.spyOn(Date, "now").mockImplementation(() => elapsedClock!);
  try {
    expect((await tick()).error).toContain("time budget");
  } finally {
    spy.mockRestore();
    elapsedClock = undefined;
  }
  expect(await live()).toEqual(before);
  expect(await durable()).toEqual(originals);
  expect((await tick()).error).toBeUndefined();
  expect(conditionals.slice(-4)).toEqual(["v1", "v1", "v1", "v1"]);
});

it("holds a decision to the window it was made on", async () => {
  const { checkDecision, openWindow } = await import("../pipeline/message-window.js");
  const body = Buffer.from(cap);
  const digest = createHash("sha256").update(body).digest("hex");
  const source = { ...feed, id: "ar-smn-decision-alerts" };
  const window = await openWindow(db.sql, source, SMN_WINDOW, [bulletinOf(body)], clock);
  const decision = (suppress: string[], retained = 1) => ({
    accepted: 1,
    terminal: 0,
    retained,
    expired: 0,
    withheld: 0,
    diagnostics: [],
    suppress,
  });
  const check = (suppress: string[], retained?: number) => () =>
    checkDecision(window, decision(suppress, retained));
  expect(check([digest])).not.toThrow();
  expect(check(["0".repeat(64)])).toThrow("which no message is");
  expect(check([], 0)).toThrow("leaves out messages");
});

it("takes back what is in force only where another message names it", async () => {
  const { suppressedRecords } = await import("../pipeline/message-window.js");
  const source = { ...feed, id: "ar-smn-taken-alerts" };
  await syncSources(db.sql, [source]);
  const at = "2026-11-07T15:48:00Z";
  const index = `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright><item><link>${url}</link></item></channel></rss>`;
  const fetch = async (input: string | URL | Request) =>
    new Response(String(input).endsWith("AR.php") ? index : cap);
  expect((await pollSmn(source, fetch, () => at)).error).toBeUndefined();

  const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
  /** The message before the one in force, which is an update of it. */
  const [, before] = /<references>[^,]+,([^,]+),/.exec(cap)!;
  const naming = (identifier: string, reference = "") => ({
    identifier,
    body: Buffer.from(
      `<alert><identifier>${identifier}</identifier><x>a,${reference},b</x></alert>`,
    ),
  });
  const take = (others: ReturnType<typeof naming>[], now = at) => {
    const window = [{ identifier: id, body: Buffer.from(cap) }, ...others];
    const known = new Map(window.map((m) => [digestOf(String(m.body)), m]));
    return db.sql.begin((tx) =>
      suppressedRecords(
        tx,
        source.id,
        { known },
        { suppress: [digestOf(cap)] },
        { stated: [], now },
      ),
    );
  };
  const refused = "which no other message names";
  await expect(take([])).rejects.toThrow(refused);
  await expect(take([naming("unrelated")])).rejects.toThrow(refused);
  // Other bytes of the same message are no word on it, nor is the one it updates.
  await expect(take([naming(id)])).rejects.toThrow(refused);
  await expect(take([naming(before!)])).rejects.toThrow(refused);
  await expect(take([naming("cancel", id)])).resolves.toHaveLength(1);
  // What builds on a message another one has made uncertain is uncertain with it.
  await expect(take([naming(before!), naming("cancel", before)])).resolves.toHaveLength(1);
  await expect(take([], "2026-11-09T00:00:00Z")).resolves.toHaveLength(1);
});

it("keeps no message and asks for nothing once its source may keep no files", async () => {
  const source = { ...feed, id: "ar-smn-kept-alerts" };
  await syncSources(db.sql, [source]);
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
    String(input).endsWith("AR.php")
      ? new Response(
          `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright><item><link>${url}</link></item></channel></rss>`,
        )
      : new Response(cap),
  );
  const tick = () => pollSmn(source, fetch, () => "2026-11-07T15:48:00Z");
  const kept = () => db.sql`SELECT 1 FROM conditions.bulletin_message WHERE source_id=${source.id}`;
  expect((await tick()).error).toBeUndefined();
  expect(await kept()).toHaveLength(1);
  await db.sql`UPDATE conditions.source
    SET effective_policy = jsonb_set(effective_policy, '{permissions,retain}', '"no"')
    WHERE id = ${source.id}`;
  await db.sql.begin((tx) => requestRawPurges(tx));
  expect(await kept()).toEqual([]);
  fetch.mockClear();
  await expect(tick()).rejects.toThrow("may be kept no longer");
  expect(fetch).not.toHaveBeenCalled();
});
