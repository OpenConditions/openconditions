import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretsKey, sealInstanceId } from "@openconditions/core/server";
import { eraseRecord } from "@openconditions/storage";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import type { FastifyInstance, InjectOptions } from "fastify";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_ROUTES } from "../admin/routes.js";
import { createAdminServer } from "../admin/server.js";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { openInstance } from "../instance/context.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { runInstanceCommand } from "../ops/instance.js";
import { type Bundle, encodeBundle } from "../releases/bundle.js";
import { RELEASE_ORIGIN } from "../releases/origin.js";
import { directoryRelease } from "../releases/release.js";
import { TRUST_ROOT } from "../releases/trust.js";
import { derived } from "./helpers/live-service.js";
import { TestPublisher } from "./helpers/releases.js";
import { registry, situationDraft, writeSituations } from "./helpers/situations.js";

const TOKEN = "management-".padEnd(40, "m");
const OPERATOR = "operator-".padEnd(40, "o");
const IRVE = "fr-irve-charging";
const FUEL = "es-minetur-fuel";
const GROUP = "hr-hc";
const SECRETS = { user: "someone-51a9", password: "password-8c32" };
const REASON = "a test of parity";
/** An account nothing was ever entered for, as it is seen. */
const NEVER = { version: 0, identity: 0 };

const publisher = new TestPublisher();
let directory: string;
const closing: (() => Promise<unknown>)[] = [];

/** One instance with the release of the working tree, its API and its command line. */
async function instance(id: string) {
  const db: TestDatabase = await createTestDatabase({ pool: { max: 4 } });
  const env = {
    NODE_ENV: "test",
    DATABASE_URL: db.url,
    OPENCONDITIONS_INSTANCE_ID: id,
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_STATE_DIR: directory,
    OPENCONDITIONS_EGRESS_ALLOWED_HOSTS: "localhost",
    [TRUST_ROOT]: join(directory, "root.json"),
    [RELEASE_ORIGIN]: "https://nowhere.invalid/bundle",
  };
  await sealInstanceId(db.sql, id);
  const ctx = await openInstance(db.sql, id, SecretsKey.parse(TEST_SECRETS_KEY), env);
  await settleInstance(ctx);
  const app = createAdminServer({
    operations: new InstanceOperations(ctx),
    instanceId: id,
    token: TOKEN,
    limits: { requests: 10_000, guesses: 10_000 },
  });
  closing.push(async () => {
    await app.close();
    await db.close();
  });
  return {
    id,
    db,
    app,
    async cli(...args: string[]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runInstanceCommand([...args, "--actor", "someone", "--json"], {
        env,
        ask: async () => "code=c&state=another",
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    },
  };
}
type Instance = Awaited<ReturnType<typeof instance>>;

const call = (
  app: FastifyInstance,
  id: string,
  method: "GET" | "POST" | "PUT",
  path: string,
  given: { body?: unknown; headers?: Record<string, string | undefined>; payload?: Buffer } = {},
) => {
  const headers: Record<string, string> = {
    authorization: `Bearer ${TOKEN}`,
    "openconditions-instance": id,
  };
  for (const [name, value] of Object.entries(given.headers ?? {})) {
    if (value === undefined) delete headers[name];
    else headers[name] = value;
  }
  const options: InjectOptions = { method, url: `/admin/v1${path}`, headers };
  if (given.payload) {
    headers["content-type"] = "application/octet-stream";
    options.payload = given.payload;
  } else if (given.body !== undefined) options.payload = given.body as object;
  return app.inject(options);
};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "oc-admin-"));
  await writeFile(join(directory, "root.json"), publisher.trustRoot);
}, 60_000);
afterAll(async () => {
  for (const close of closing) await close();
  await rm(directory, { recursive: true, force: true });
}, 60_000);

describe("the command line, a file and the API", () => {
  /** What is the same for the same operation, whenever and by whomever it is done. */
  const plain = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (key, item) => {
        if (["at", "id"].includes(key) && typeof item !== "string") return undefined;
        // Physical database sizes differ. Compare the extra room required and
        // every declared limit, including the operator's database size limit.
        if (
          typeof item?.databaseBytes === "number" &&
          typeof item.headroom?.requiredBytes === "number"
        ) {
          const { databaseBytes, headroom, ...rest } = item;
          return {
            ...rest,
            headroom: { ...headroom, requiredBytes: headroom.requiredBytes - databaseBytes },
          };
        }
        if (key === "token") return undefined;
        if (key === "actor") return String(item).replace(/^(?:cli|api):/, "");
        return typeof item === "string"
          ? item.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<instant>")
          : item;
      }),
    );
  let one: Instance;
  let other: Instance;
  let bundle: Bundle;
  let bundlePath: string;
  beforeAll(async () => {
    one = await instance("parity.example.org");
    other = await instance("parity.example.org");
    const image = await directoryRelease(join(import.meta.dirname, "../../dist"));
    const next = await derived(image, 2, {
      files: {
        "feeds/fuel/es.jsonc": (text) => text.replace('"cadenceSec": 1800', '"cadenceSec": 3600'),
      },
      readers: { "charging/irve": (code) => `${code}\n` },
    });
    bundle = await publisher.publish(next);
    bundlePath = join(directory, "bundle");
    await writeFile(bundlePath, await encodeBundle(bundle));
  }, 120_000);

  const used = new Set<string>();
  /** Does one thing on both instances, each its way, and says what the API answered. */
  async function same(
    operationId: string,
    cli: string[],
    api: Parameters<typeof call>[4] & { path?: string } = {},
  ) {
    used.add(operationId);
    const route = ADMIN_ROUTES.find((known) => known.operationId === operationId)!;
    const answer = await call(other.app, other.id, route.method, api.path ?? route.path, api);
    const typed = await one.cli(...cli);
    if (answer.statusCode === 200) {
      expect(typed.out, typed.err).not.toBe("");
      const body = answer.json();
      // The answer is what the contract says it is.
      const read = route.response.safeParse(body);
      expect(read.error, operationId).toBeUndefined();
      const printed = JSON.parse(typed.out);
      expect(plain(body), operationId).toEqual(
        plain(Array.isArray(printed) && !Array.isArray(body) ? printed[0] : printed),
      );
      return body;
    }
    expect([typed.code, typed.out], typed.out).toEqual([1, ""]);
    expect(answer.json().message).toBe(typed.err.split("\n")[0]);
    return answer.json();
  }
  const why = ["--reason", REASON];
  const who = { actor: "someone", reason: REASON };
  const expected = ({ revision, digest }: { revision: number; digest: string }) => ({
    revision,
    digest,
  });
  const tokenOf = (p: { revision: number; digest: string }) => `${p.revision}.${p.digest}`;

  it("come to the same in every operation", async () => {
    await same("getStatus", ["status"]);
    await same("listFeeds", ["feeds"]);
    const unselected = await same("getFeed", ["feeds", IRVE], { path: `/feeds/${IRVE}` });
    expect(unselected.choices.endpoints).toContainEqual({ role: "status", minCadenceSec: 600 });
    expect(unselected.settings).toBeUndefined();

    const change = {
      feeds: { [IRVE]: { cadence: { status: 900 } }, [FUEL]: { role: "heavy" } },
    };
    const options = [
      ...["--approve", IRVE, "--approve", FUEL, "--role", `${FUEL}=heavy`],
      ...["--cadence", `${IRVE}.status=900`],
    ];
    const preview = await same("previewChange", ["preview", ...options], { body: { change } });
    const applied = await same(
      "applyChange",
      ["apply", ...options, "--preview", tokenOf(preview), "--accept-uncertain-cost", ...why],
      { body: { change, expected: expected(preview), uncertainCost: true, ...who } },
    );
    expect(applied.outcome).toBe("committed");
    // Asked again, both answer with the decision that was made.
    await same(
      "applyChange",
      ["apply", ...options, "--preview", tokenOf(preview), "--accept-uncertain-cost", ...why],
      {
        body: { change, expected: expected(preview), uncertainCost: true, ...who },
      },
    );
    await same("getDecision", ["decision", tokenOf(preview)], {
      path: `/decisions/${preview.digest}`,
    });
    const attempt = await call(other.app, other.id, "GET", `/attempts/${preview.digest}`);
    used.add("getAttempt");
    expect(attempt.json()).toMatchObject({ state: "decided", decision: { id: applied.id } });
    const chosen = await same("getFeed", ["feeds", IRVE], { path: `/feeds/${IRVE}` });
    expect(chosen.settings).toMatchObject({ role: "primary", cadence: { status: 900 } });
    // What may be chosen is the publisher's, whatever is chosen now.
    expect(chosen.choices).toEqual(unselected.choices);
    const stale = { change: { feeds: { [IRVE]: null } }, expected: expected(preview), ...who };
    await same("pauseFeeds", ["pause", IRVE, ...why], { body: { ids: [IRVE], ...who } });
    const paused = await same("getFeed", ["feeds", IRVE], { path: `/feeds/${IRVE}` });
    const { version } = paused;
    await same("resumeFeeds", ["resume", `${IRVE}=${version}`, ...why], {
      body: { feeds: [{ id: IRVE, version }], ...who },
    });
    const outdated = await call(other.app, other.id, "POST", "/apply", {
      body: { ...stale, expected: { ...stale.expected, digest: "0".repeat(64) } },
    });
    expect([outdated.statusCode, outdated.json().error]).toEqual([409, "stale"]);
    await same("pauseFeeds", ["pause", "fi-digitraffic-events", ...why], {
      body: { ids: ["fi-digitraffic-events"], ...who },
    });

    await same("getCosts", ["costs"]);
    await same("getPreset", ["preset", "regional", "--area", "8,49,9,50"], {
      path: "/presets/regional?area=8,49,9,50",
    });

    // A file: what one exports, either takes, by either way.
    const exported = await same("exportConfiguration", ["export"]);
    const edited = { ...exported, feeds: { [IRVE]: exported.feeds[IRVE] } };
    const file = join(directory, "configuration.json");
    await writeFile(file, JSON.stringify(edited));
    const byFile = await same("previewChange", ["preview", "--file", file], {
      body: { configuration: edited },
    });
    expect(byFile.restricts).toEqual([{ id: FUEL, why: "deselected", what: "it is deselected" }]);
    await same("applyChange", ["apply", "--file", file, "--preview", tokenOf(byFile), ...why], {
      body: { configuration: edited, expected: expected(byFile), ...who },
    });

    await same("listAccounts", ["credentials"]);
    for (const [field, value] of Object.entries(SECRETS)) {
      await writeFile(join(directory, field), value);
    }
    const values = Object.keys(SECRETS).flatMap((f) => ["--value", `${f}=${join(directory, f)}`]);
    /** The account as a page would show it now. */
    const seen = async (account: string) => {
      const standings: { account: string; version: number; identity: number }[] = (
        await call(other.app, other.id, "GET", "/credentials")
      ).json();
      const { version: at, identity } = standings.find((known) => known.account === account)!;
      return { version: at, identity };
    };
    const set = async (access: string[], body: object) =>
      same("setCredentials", ["credentials", "set", GROUP, ...values, ...access, ...why], {
        path: `/credentials/${GROUP}`,
        body: { values: SECRETS, seen: await seen(GROUP), ...who, ...body },
      });
    await set([], {});
    expect((await set([], {})).error).toBe("invalid");
    await set(["--access", "changed"], { access: "changed" });
    await same("revokeCredentials", ["credentials", "revoke", GROUP, ...why], {
      path: `/credentials/${GROUP}/revoke`,
      body: who,
    });

    await same("importRelease", ["import", bundlePath, ...why], {
      path: `/import?actor=someone&reason=${encodeURIComponent(REASON)}`,
      payload: await encodeBundle(bundle),
    });
    const staged = await same("previewChange", ["preview", "--release", "staged"], {
      body: {
        change: {
          release: {
            digest: (await one.cli("status").then((s) => JSON.parse(s.out))).staged.digest,
          },
        },
      },
    });
    expect(staged.release).toMatchObject({ kind: "both", families: ["charging/irve"] });
    const code = {
      publisher: staged.release.to.publisher,
      digests: [staged.release.code[0].digest],
    };
    const install = ["apply", "--release", "staged", "--preview", tokenOf(staged), ...why];
    const unapproved = await same("applyChange", install, {
      body: { change: staged.change, expected: expected(staged), ...who },
    });
    expect(unapproved).toMatchObject({
      outcome: "refused",
      result: { blockers: [{ code: "code_approval" }] },
    });
    await same(
      "applyChange",
      [...install, "--code-publisher", code.publisher, "--code", code.digests[0]],
      { body: { change: staged.change, expected: expected(staged), code, ...who } },
    );

    const back = (await call(other.app, other.id, "GET", "/rollback")).json();
    used.add("getRollback");
    const undo = await same("previewChange", ["preview", "--release", "previous", "--downgrade"], {
      body: back,
    });
    await same(
      "applyChange",
      ["apply", "--release", "previous", "--downgrade", "--preview", tokenOf(undo), ...why],
      { body: { ...back, expected: expected(undo), ...who } },
    );

    await same("denyFeeds", ["deny", IRVE, ...why], { body: { ids: [IRVE], ...who } });
    await same("denyFeeds", ["deny", "no-such-feed", ...why], {
      body: { ids: ["no-such-feed"], ...who },
    });
    await same("repairInstance", ["repair", ...why], { body: who });
    expect((await same("checkRelease", ["check", ...why], { body: who })).error).toBe("provider");

    const begun = await call(other.app, other.id, "POST", "/logins/eumetsat");
    used.add("beginLogin");
    expect(begun.json().url).toContain("https://user.eumetsat.int/cas/");
    const refused = await one.cli("login", "eumetsat", ...why);
    const answered = await call(other.app, other.id, "POST", "/logins/eumetsat/complete", {
      body: {
        login: begun.json().login,
        answer: "code=c&state=another",
        seen: NEVER,
        ...who,
      },
    });
    used.add("completeLogin");
    expect(refused.err).toContain(answered.json().message);
    used.add("importLogin");
    const imported = await call(other.app, other.id, "POST", `/logins/${GROUP}/import`, {
      body: { refreshToken: "some-token", seen: await seen(GROUP), ...who },
    });
    expect(imported.statusCode).toBe(422);
    expect(imported.json().message).toContain("is no account one logs in to");

    const decisions = await same("listDecisions", ["decisions"]);
    expect(decisions.length).toBeGreaterThan(8);
    await same("getStatus", ["status"]);
    expect([...used].sort()).toEqual(ADMIN_ROUTES.map(({ operationId }) => operationId).sort());

    // The databases agree as well, down to who decided by which way.
    const state = async ({ db }: Instance) =>
      plain({
        approvals: await db.sql`
          SELECT source_id, epoch, review, delegated, generation, schedule, blocked, accounts
            FROM conditions.source_approval ORDER BY 1`,
        settings: await db.sql`SELECT * FROM conditions.feed_setting ORDER BY 1`,
        revision:
          await db.sql`SELECT revision, release, previous_release FROM conditions.instance_state`,
        accounts:
          await db.sql`SELECT account, version, identity FROM conditions.provider_credential`,
      });
    expect(await state(other)).toEqual(await state(one));
    const actors = async ({ db }: Instance) =>
      (await db.sql`SELECT DISTINCT actor FROM conditions.instance_decision ORDER BY 1`).map(
        (row) => row["actor"],
      );
    expect([await actors(one), await actors(other)]).toEqual([
      ["cli:someone", expect.stringMatching(/^image:/)],
      ["api:someone", expect.stringMatching(/^image:/)],
    ]);
  }, 180_000);
});

it("tells OpenMapX to discard cached answers after a single record is erased", async () => {
  const { app, id, db } = await instance("erase.example.org");
  const source = "de-autobahn-events";
  const draft = situationDraft("erase", {}, source);
  await writeSituations(db.sql, source, [draft]);
  const status = async () => {
    const response = await call(app, id, "GET", "/status");
    expect(response.statusCode).toBe(200);
    return response.json<{ revision: number; restricted: number }>();
  };
  const before = await status();
  const ref = { class: "situation" as const, id: String(draft["id"]) };
  const context = { registry, instanceId: id, now: "2026-09-06T10:01:00.000Z" };
  expect(await eraseRecord(db.sql, ref, context)).toBe("erased");
  const after = await status();
  expect(after.restricted).toBeGreaterThan(before.restricted);
  expect(after.restricted).toBe(after.revision);
});

it("shows a held feed through opt in, opt out and a fresh approval, with the same scope as the CLI", async () => {
  const { app, id, db, cli } = await instance("repair.example.org");
  const source = "fi-digitraffic-events";
  const who = { actor: "admin", reason: "checked the licence" };
  const post = (path: string, body: object) => call(app, id, "POST", path, { body });
  const plain = { change: { feeds: { [source]: {} } } };
  const repair = { ...plain, retained: [source] };
  const preview = async (input: object) => {
    const response = await post("/preview", input);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const apply = (input: object, { revision, digest }: { revision: number; digest: string }) =>
    post("/apply", { ...input, ...who, expected: { revision, digest }, uncertainCost: true });
  const reader = Fastify();
  closing.push(() => reader.close());
  registerScope(reader, OPERATOR);
  registerApiRoutes(reader, db.sql, { registry });
  const visible = async () =>
    (await reader.inject({ url: `/situations?source=${source}` })).json().records.length;

  expect((await apply(plain, await preview(plain))).json().outcome).toBe("committed");
  await writeSituations(db.sql, source, [situationDraft("one", {}, source)]);
  await writeSituations(db.sql, "nl-ndw-events", [situationDraft("other", {}, "nl-ndw-events")]);
  expect(await visible()).toBe(1);
  await post("/deny", { ...who, ids: [source], uses: ["redistribute"] });
  expect(await visible()).toBe(0);
  const [row] = await db.sql`SELECT effective_since FROM conditions.source WHERE id = ${source}`;
  const held = {
    uses: ["redistribute"],
    reason: "operator",
    since: row!["effective_since"].toISOString(),
  };
  const waiting = await preview(plain);
  expect(waiting.feeds).toMatchObject([{ id: source, actions: ["wait"], held }]);
  expect(waiting.feeds[0]).not.toHaveProperty("review");
  expect(waiting.feeds[0]).not.toHaveProperty("retained");
  const replacement = await preview({
    configuration: { format: "openconditions-configuration/1", feeds: {} },
  });
  expect(replacement.feeds).toMatchObject([
    { id: source, actions: ["end"], state: "not_selected", held },
  ]);
  expect(replacement.feeds[0]).not.toHaveProperty("review");
  const consent = await preview(repair);
  expect(consent.feeds).toMatchObject([
    {
      id: source,
      actions: ["approve"],
      held,
      review: expect.stringMatching(/^r1\.\d+\.[0-9a-f]{20}\+retained$/),
      retained: {
        kept: { situations: 1, features: 0, offers: 0, readings: 0, rawFiles: 0, fused: 0 },
        before: { read: 1, share: 0, copy: 0 },
        after: { read: 1, share: 1, copy: 1 },
      },
    },
  ]);
  expect((await preview(plain)).digest).toBe(waiting.digest);
  expect((await apply(plain, consent)).statusCode).toBe(409);
  expect((await apply(repair, waiting)).statusCode).toBe(409);
  const shown = await cli("preview", "--retained", source);
  expect(JSON.parse(shown.out).feeds).toEqual(consent.feeds);

  // A change in the material under review alone invalidates consent.
  await writeSituations(db.sql, source, [
    situationDraft("one", {}, source),
    situationDraft("two", {}, source),
  ]);
  expect((await apply(repair, consent)).statusCode).toBe(409);
  const fresh = await preview(repair);
  expect(fresh.feeds[0].retained.after).toEqual({ read: 2, share: 2, copy: 2 });
  expect(await visible()).toBe(0);
  const accepted = (await apply(repair, fresh)).json();
  expect(accepted.outcome).toBe("committed");
  expect(accepted.review.feeds[0]).toMatchObject({
    held,
    review: fresh.feeds[0].review,
    retained: fresh.feeds[0].retained,
  });
  expect(await visible()).toBe(2);
  expect((await apply(repair, fresh)).json()).toEqual(accepted);
  const mixed = { ...repair, change: fresh.change };
  expect((await apply(mixed, fresh)).statusCode).toBe(400);
  expect((await preview(repair)).unchanged).toBe(true);
}, 60_000);

describe("who may administer", () => {
  let a: Instance;
  let b: Instance;
  beforeAll(async () => {
    // As a copied deployment would have it: the same token and the same keys.
    a = await instance("one.example.org");
    b = await instance("two.example.org");
  }, 120_000);
  const who = { actor: "someone", reason: "a test" };

  it("is nobody without the token, whatever they ask for", async () => {
    const paths = [
      ...ADMIN_ROUTES.map(({ method, path }) => [method, path.replace(/\{\w+\}/g, "x")] as const),
      ["GET", "/openapi.json"],
      ["GET", "/nothing"],
    ] as const;
    for (const [method, path] of paths) {
      for (const authorization of [undefined, `Bearer ${OPERATOR}`, "Basic bTpt", "Bearer"]) {
        const answer = await call(a.app, a.id, method, path, { headers: { authorization } });
        expect([path, answer.statusCode]).toEqual([path, 401]);
        expect(answer.headers["www-authenticate"]).toBe("Bearer");
      }
    }
  });

  it("is no browser, even with the token, and no preflight is answered", async () => {
    for (const headers of [
      { origin: "https://maps.example.org" },
      { cookie: "session=1" },
      { "sec-fetch-site": "same-origin" },
    ]) {
      const answer = await call(a.app, a.id, "GET", "/status", { headers });
      expect([answer.statusCode, answer.json().error]).toEqual([403, "browser"]);
    }
    // Node's own fetch says this much of itself, and is a server's.
    const server = await call(a.app, a.id, "GET", "/status", {
      headers: { "sec-fetch-mode": "cors" },
    });
    expect(server.statusCode).toBe(200);
    const preflight = await a.app.inject({
      method: "OPTIONS",
      url: "/admin/v1/apply",
      headers: { origin: "https://maps.example.org", "access-control-request-method": "POST" },
    });
    expect(preflight.statusCode).toBe(403);
    expect(Object.keys(preflight.headers).join()).not.toMatch(/access-control/);
  });

  it("is refused on another instance, as sent and as rewritten", async () => {
    const change = { feeds: { [IRVE]: {} } };
    const preview = (await call(a.app, a.id, "POST", "/preview", { body: { change } })).json();
    const body = {
      change,
      expected: { revision: preview.revision, digest: preview.digest },
      uncertainCost: true,
      ...who,
    };
    for (const [method, path, sent] of [
      ["POST", "/apply", body],
      ["POST", "/deny", { ids: [IRVE], ...who }],
      ["PUT", `/credentials/${GROUP}`, { values: SECRETS, seen: NEVER, ...who }],
      ["GET", "/status", undefined],
    ] as const) {
      const replayed = await call(b.app, a.id, method, path, { body: sent });
      expect([path, replayed.statusCode, replayed.json().error]).toEqual([
        path,
        421,
        "other_instance",
      ]);
    }
    // Both stand at one revision; the preview still is the first one's alone.
    const rewritten = await call(b.app, b.id, "POST", "/apply", { body });
    expect([rewritten.statusCode, rewritten.json().error]).toEqual([409, "stale"]);
    expect((await b.db.sql`SELECT 1 FROM conditions.source_approval`).length).toBe(0);
    expect((await call(a.app, a.id, "POST", "/apply", { body })).json().outcome).toBe("committed");
  });

  it("gets its requests bounded, and told what is wrong without what was sent", async () => {
    const secret = "a-secret-4711";
    const put = (body: unknown) => call(a.app, a.id, "PUT", `/credentials/${GROUP}`, { body });
    const seen = NEVER;
    for (const body of [
      { values: { user: secret, password: { nested: secret } }, seen, ...who },
      { values: { user: secret }, seen, ...who },
      { values: { [secret]: "x" }, seen, ...who },
      { values: { user: secret, password: secret }, seen },
      { values: SECRETS, seen, actor: "", reason: secret },
      { values: { user: secret, password: secret }, ...who },
    ]) {
      const answer = await put(body);
      expect([400, 422]).toContain(answer.statusCode);
      if (!("reason" in body && body.reason === secret)) {
        expect(answer.body, answer.body).not.toContain(secret);
      }
    }
    const large = await put({ values: { user: "x".repeat(300_000) }, ...who });
    expect([large.statusCode, large.json().error]).toEqual([413, "too_large"]);
    const garbled = await a.app.inject({
      method: "POST",
      url: "/admin/v1/repair",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "openconditions-instance": a.id,
        "content-type": "application/json",
      },
      payload: `{"actor": "${secret}`,
    });
    expect([garbled.statusCode, garbled.body.includes(secret)]).toEqual([400, false]);
    const typed = await call(a.app, a.id, "POST", "/import?actor=x&reason=y", {
      payload: Buffer.from("no bundle"),
    });
    expect([typed.statusCode, typed.json().error]).toEqual([422, "invalid"]);
  });

  it("is told what is wrong with a change, and that this is no fault of the service", async () => {
    const definition = { operator: "minetur", product: "fuel", name: "My own" };
    const own = (over: object) => ({ domain: "fuel", region: "es", definition: over });
    const complete = {
      ...definition,
      tier: "authoritative",
      format: "minetur",
      endpoints: { main: { url: "https://mirror.example.test/x", cadenceSec: 60 } },
      freshnessWindowSec: 86400,
      license: "CC-BY-4.0",
      licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      attribution: "Mine",
      privacyUrl: "https://mirror.example.test/privacy",
    };
    const file = { format: "openconditions-configuration/1", feeds: {} };
    for (const [body, why] of [
      [{ change: { release: { digest: "0".repeat(64) } } }, /no release 000000000000 is held/],
      [{ change: { local: { [FUEL]: own(definition) } } }, /local\/fuel\/es\.jsonc feeds\[0\]/],
      [{ configuration: { ...file, local: [own(definition)] } }, /feeds\[0\]\.tier/],
      [{ change: { local: { [FUEL]: own(complete) } } }, /more often than every 1800 s/],
    ] as const) {
      const answer = await call(a.app, a.id, "POST", "/preview", { body });
      expect([answer.statusCode, answer.json().error], answer.body).toEqual([422, "invalid"]);
      expect(answer.json().message).toMatch(why);
    }
  });

  it("gives one change or one configuration, and is told which of the two is wrong", async () => {
    const file = { format: "openconditions-configuration/1", feeds: {} };
    for (const [body, why] of [
      [{}, /^body: give either a change or a configuration$/],
      [{ change: {}, configuration: file }, /^body: give either a change or a configuration$/],
      [{ change: { feeds: { "Not-An-Id": {} } } }, /^body: change\.feeds: it names something/],
      [{ change: { capacity: { databaseBytes: -1 } } }, /^body: change\.capacity\.databaseBytes: /],
      [{ configuration: { ...file, format: "2" } }, /^body: configuration\.format: /],
      [{ change: {}, sideways: true }, /^body: it names something there is not$/],
    ] as const) {
      const answer = await call(a.app, a.id, "POST", "/preview", { body });
      expect([answer.statusCode, answer.json().error], answer.body).toEqual([400, "malformed"]);
      expect(answer.json().message).toMatch(why);
    }
  });

  it("covers the material kept of a feed beside a whole file, and of none it does not approve", async () => {
    const configuration = { format: "openconditions-configuration/1", feeds: { [FUEL]: {} } };
    const body = { configuration, retained: [FUEL] };
    const preview = (await call(a.app, a.id, "POST", "/preview", { body })).json();
    expect(preview.change.feeds).toMatchObject({ [FUEL]: { retained: true } });
    const refused = await call(a.app, a.id, "POST", "/preview", {
      body: { configuration, retained: [IRVE] },
    });
    expect([refused.statusCode, refused.json().message]).toEqual([
      422,
      expect.stringContaining("the change does not approve it"),
    ]);
  });

  it("refuses bulk, repeated and mixed retained consent on preview and apply", async () => {
    const feeds = { [IRVE]: {}, [FUEL]: {} };
    const change = { feeds };
    const configuration = { format: "openconditions-configuration/1", feeds };
    const marked = { feeds: { ...feeds, [IRVE]: { retained: true } } };
    for (const input of [
      { change, retained: ["*"] },
      { change, retained: [IRVE, FUEL] },
      { change, retained: [IRVE, IRVE] },
      { configuration, retained: [IRVE, FUEL] },
      { configuration: { ...configuration, ...marked }, retained: [FUEL] },
      { change: marked, retained: [FUEL] },
      { change: marked, retained: [IRVE] },
      { change: { feeds: { [IRVE]: { retained: true }, [FUEL]: { retained: true } } } },
      { change: { feeds: { [IRVE]: { retained: true, approve: false } } } },
    ]) {
      const expected = { revision: 1, digest: "0".repeat(64) };
      for (const path of ["/preview", "/apply"]) {
        const body = path === "/preview" ? input : { ...input, ...who, expected };
        const refused = await call(a.app, a.id, "POST", path, { body });
        expect([400, 422], JSON.stringify(body)).toContain(refused.statusCode);
      }
    }
  });

  it("may send so much a minute, and guess far less", async () => {
    const limited = createAdminServer({
      operations: {} as InstanceOperations,
      instanceId: a.id,
      token: TOKEN,
      limits: { requests: 3, guesses: 2 },
    });
    try {
      const guess = () =>
        call(limited, a.id, "GET", "/nothing", { headers: { authorization: "Bearer x" } });
      expect([(await guess()).statusCode, (await guess()).statusCode]).toEqual([401, 401]);
      const spent = await guess();
      expect([spent.statusCode, Number(spent.headers["retry-after"]) > 0]).toEqual([429, true]);
      const known = [];
      for (let i = 0; i < 4; i++)
        known.push((await call(limited, a.id, "GET", "/nothing")).statusCode);
      expect(known).toEqual([404, 404, 404, 429]);
    } finally {
      await limited.close();
    }
  });

  it("hides what this service itself failed at", async () => {
    const broken = createAdminServer({
      operations: {
        status: async () => {
          throw Object.assign(new Error("connect ECONNREFUSED postgres://u:pw@db"), { code: "X" });
        },
      } as unknown as InstanceOperations,
      instanceId: a.id,
      token: TOKEN,
    });
    try {
      const answer = await call(broken, a.id, "GET", "/status");
      expect([answer.statusCode, answer.body.includes("pw@db")]).toEqual([500, false]);
    } finally {
      await broken.close();
    }
  });
});
