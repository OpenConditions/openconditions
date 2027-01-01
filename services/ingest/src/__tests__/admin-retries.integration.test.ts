import { dumpHolds, dumpTable } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAdminServer } from "../admin/server.js";
import { CommitUnknown } from "../authority/known-commit.js";
import { InstanceOperations } from "../instance/operations.js";
import { encodeBundle } from "../releases/bundle.js";
import * as origin from "../releases/origin.js";
import {
  INSTANCE,
  IRVE,
  MINETUR,
  type TestInstance,
  testInstance,
  testRelease,
  tryingRunner,
  WHO,
} from "./helpers/instance.js";
import { ACCOUNT, keyedFiles } from "./helpers/keyed.js";

const token = "test".repeat(10);
const headers = { authorization: `Bearer ${token}`, "openconditions-instance": INSTANCE };
const who = { actor: "alex", reason: "a test" };
const request = "a".repeat(63);
let t: TestInstance;
const listener = () =>
  createAdminServer({ operations: new InstanceOperations(t.ctx), instanceId: INSTANCE, token });
let app: ReturnType<typeof listener>;
beforeEach(async () => {
  t = await testInstance({ image: testRelease(1, { files: keyedFiles() }) });
  app = listener();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await t.close();
});
const restart = async () => {
  await app.close();
  app = listener();
};
const post = (path: string, body: object) =>
  app.inject({ method: "POST", url: `/admin/v1/${path}`, headers, payload: { ...who, ...body } });
const lookup = (key = request) =>
  app.inject({ method: "GET", url: `/admin/v1/attempts/${key}`, headers });
const conflict = async (response: ReturnType<typeof post>) => {
  const answer = await response;
  expect([answer.statusCode, answer.json().error]).toEqual([409, "conflict"]);
};

it("accepts only distinct request and preview names", async () => {
  for (const key of ["a".repeat(15), "a".repeat(64), "z".repeat(64)]) {
    expect((await post("repair", { request: key })).statusCode).toBe(400);
  }
  expect((await lookup("z".repeat(64))).statusCode).toBe(400);
  expect((await lookup("a".repeat(64))).json()).toEqual({ state: "none" });
  const first = await post("repair", { request });
  expect(first.statusCode).toBe(200);
  expect((await lookup()).json()).toEqual({ state: "decided", decision: first.json() });
});

it("replays the same request after restart, never another operation or actor", async () => {
  const first = await post("repair", { request });
  expect(first.statusCode).toBe(200);
  await restart();
  expect((await post("repair", { request })).json()).toEqual(first.json());
  await conflict(post("repair", { request, actor: "other" }));
  await conflict(post("repair", { request, reason: "else" }));
  await conflict(post("pause", { ids: [IRVE], request }));
  await conflict(post("deny", { ids: [IRVE], request }));
  const unbound = "old-0123456789abcdef";
  await t.operations.repair({ ...WHO, request: unbound });
  await conflict(post("repair", { request: unbound }));
});

it.each([true, false])("binds the whole apply even by preview alone (named %s)", async (named) => {
  const change = { feeds: { [IRVE]: {} } };
  const { revision, digest } = await t.operations.preview(change);
  const body = {
    change,
    expected: { revision, digest },
    uncertainCost: true,
    ...(named ? { request } : {}),
  };
  const first = await post("apply", body);
  expect(first.json().outcome).toBe("committed");
  await restart();
  expect((await post("apply", body)).json()).toEqual(first.json());
  for (const altered of [
    { actor: "other" },
    { uncertainCost: undefined },
    { expected: { revision: revision + 1, digest } },
    { change: {} },
    { request: "another-0123456789" },
  ])
    await conflict(post("apply", { ...body, ...altered }));
});

it("lets anybody pause what is paused already, as often as they like", async () => {
  await t.approve(IRVE);
  const pause = (n: number) =>
    post("pause", { ids: [IRVE], reason: `because ${n}`, request: `pause-000000000${n}` });
  expect((await pause(1)).json()).toMatchObject({ outcome: "committed", result: {} });
  for (const n of [2, 3, 4]) {
    const again = await pause(n);
    expect([again.statusCode, again.json().result]).toEqual([200, { unchanged: true }]);
    expect(again.json()).not.toHaveProperty("revision");
    // A reply that was lost is found under its own name all the same.
    expect((await lookup(`pause-000000000${n}`)).json()).toMatchObject({
      state: "decided",
      decision: { reason: `because ${n}` },
    });
  }
});

it("binds an unnamed apply alongside its decision, even if the response is lost", async () => {
  const change = { feeds: { [IRVE]: {} } };
  const { revision, digest } = await t.operations.preview(change);
  await t.sql`CREATE FUNCTION conditions.require_binding() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT EXISTS (SELECT FROM conditions.instance_request WHERE name = NEW.preview)
        THEN RAISE EXCEPTION 'missing apply proof'; END IF;
      RETURN NEW;
    END $$`;
  await t.sql`CREATE CONSTRAINT TRIGGER require_binding AFTER INSERT ON conditions.instance_decision
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION conditions.require_binding()`;
  const body = { change, expected: { revision, digest }, uncertainCost: true };
  const first = await post("apply", body);
  expect(first.json().outcome).toBe("committed");
  await restart();
  expect((await post("apply", body)).json()).toEqual(first.json());
});

it.each(["success", "failure", "interrupt"])(
  "distinguishes a pending restriction across listeners (%s)",
  async (end) => {
    await t.approve(MINETUR);
    const change = { feeds: { [MINETUR]: null, [IRVE]: {} } };
    const { revision, digest } = await t.operations.preview(change);
    const body = { ...who, request, change, expected: { revision, digest }, uncertainCost: true };
    let started!: () => void;
    let finish!: () => void;
    const ready = new Promise<void>((done) => {
      started = done;
    });
    const gate = new Promise<void>((done) => {
      finish = done;
    });
    t.ctx.importers = tryingRunner(new Map(), async () => {
      started();
      await gate;
      if (end === "failure") throw new Error("broken trial");
    });
    const first = post("apply", body);
    const other = listener();
    try {
      await ready;
      const find = (key: string) =>
        other.inject({ method: "GET", headers, url: `/admin/v1/attempts/${key}` });
      for (const key of [request, digest]) {
        expect((await find(key)).json()).toMatchObject({
          state: "running",
          decision: { outcome: "restricted" },
        });
      }
      await conflict(
        other.inject({ method: "POST", headers, url: "/admin/v1/apply", payload: body }),
      );
      if (end === "interrupt") await t.operations.interrupt({ digest, revision }, WHO);
      finish();
      const reply = await first;
      const outcome = end === "success" ? "committed" : "restricted";
      if (end !== "interrupt") expect(reply.json().outcome).toBe(outcome);
      expect((await find(request)).json()).toMatchObject({
        state: "decided",
        decision: { outcome },
      });
      expect((await post("apply", body)).json().outcome).toBe(outcome);
      expect(
        await t.sql`SELECT 1 FROM conditions.instance_decision WHERE request = ${request}`,
      ).toHaveLength(1);
      expect((await t.operations.feed(IRVE))?.selected).toBe(end === "success");
    } finally {
      finish();
      await first;
      await other.close();
    }
  },
  60_000,
);

it("cannot start the same check in a second listener or after an unconfirmed outcome", async () => {
  let stop!: () => void;
  const waiting = new Promise<never>((_, reject) => {
    stop = () => reject(new CommitUnknown("uncertain"));
  });
  const download = vi.spyOn(origin, "downloadBundle").mockReturnValue(waiting);
  const started = post("check", { request });
  const other = listener();
  try {
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect((await lookup()).json()).toEqual({ state: "running" });
    const remote = await other.inject({
      method: "GET",
      headers,
      url: `/admin/v1/attempts/${request}`,
    });
    expect(remote.json()).toEqual({ state: "claimed" });
    await conflict(
      other.inject({
        method: "POST",
        url: "/admin/v1/check",
        headers,
        payload: { ...who, request },
      }),
    );
    await conflict(post("check", { request, actor: "another" }));
  } finally {
    stop();
    await other.close();
  }
  expect((await started).statusCode).toBe(500);
  await restart();
  expect((await lookup()).json()).toEqual({ state: "claimed" });
  await conflict(post("check", { request }));
  expect(download).toHaveBeenCalledOnce();
});

it("binds upload bytes and distinguishes a check, even when nothing was withdrawn", async () => {
  const bundle = await t.publisher.publish(testRelease(2));
  const bytes = await encodeBundle(bundle);
  const upload = (payload: Buffer) =>
    app.inject({
      method: "POST",
      url: `/admin/v1/import?actor=alex&reason=test&request=${request}`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload,
    });
  const download = vi.spyOn(origin, "downloadBundle").mockResolvedValue(bundle);
  const first = await upload(bytes);
  expect(first.json().release).toMatchObject({ sequence: 2 });
  await restart();
  expect((await upload(bytes)).json()).toEqual(first.json());
  await conflict(upload(Buffer.from("different")));
  await conflict(post("check", { reason: "test", request }));
  expect(download).not.toHaveBeenCalled();
  expect((await lookup()).json()).toMatchObject({
    state: "decided",
    decision: { result: { intake: first.json() } },
  });
});

it("never repeats a named denial after another operator has restored the feed", async () => {
  await t.approve(IRVE);
  const deny = (key: string) => post("deny", { ids: [IRVE], uses: ["display"], request: key });
  const first = await deny(request);
  expect(first.json().denied).toContain(IRVE);
  const other = "another-0123456789";
  const unchanged = await deny(other);
  expect(unchanged.json().unchanged).toContain(IRVE);
  await t.apply({ feeds: { [IRVE]: { retained: true } } });
  const revision = (await t.operations.status()).revision;
  await restart();
  expect((await deny(request)).json()).toEqual(first.json());
  expect((await deny(other)).json()).toEqual(unchanged.json());
  expect((await t.operations.status()).revision).toBe(revision);
});

it("binds credential inputs and account without retaining the submitted values", async () => {
  const password = "test-password-3839";
  const set = (values: object, account = ACCOUNT) =>
    app.inject({
      method: "PUT",
      url: `/admin/v1/credentials/${account}`,
      headers,
      payload: { ...who, request, seen: { version: 0, identity: 0 }, values },
    });
  const first = await set({ user: "one", password });
  expect(first.statusCode, first.body).toBe(200);
  await restart();
  expect((await set({ password, user: "one" })).json()).toEqual(first.json());
  await conflict(set({ user: "one", password: "changed" }));
  await conflict(set({ user: "one", password }, "other"));
  for (const table of ["instance_request", "instance_decision"]) {
    expect(dumpHolds(await dumpTable(t.sql, table), password)).toBe(false);
  }
});

it("replays the original resume receipt without lifting a second pause", async () => {
  await t.approve(IRVE);
  await t.operations.pause([IRVE], WHO);
  const version = (await t.operations.feed(IRVE))!.version;
  const body = { feeds: [{ id: IRVE, version }], request };
  const first = await post("resume", body);
  expect(first.json().outcome).toBe("committed");
  await t.operations.pause([IRVE], { ...WHO, reason: "another pause" });
  await restart();
  expect((await post("resume", body)).json()).toEqual(first.json());
  expect((await post("resume", { feeds: body.feeds })).statusCode).toBe(409);
  expect((await t.operations.feed(IRVE))!.state).toBe("paused");
});
