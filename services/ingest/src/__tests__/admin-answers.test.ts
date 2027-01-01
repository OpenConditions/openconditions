import { sha256Hex } from "@openconditions/model";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it } from "vitest";
import { Attempts } from "../admin/attempts.js";
import { createAdminServer } from "../admin/server.js";
import type { InstanceOperations } from "../instance/operations.js";

/** What goes out through the administration API, and what becomes of an attempt whose answer does not arrive. */

const TOKEN = "management-".padEnd(40, "m");
const INSTANCE = "one.example.org";
const DIGEST = "ab".repeat(32);
const who = { actor: "someone", reason: "a test" };
const decision = {
  id: 7,
  at: "2026-12-31T00:00:00.000Z",
  actor: "api:someone",
  reason: "a test",
  action: "credentials",
  baseRevision: 1,
  revision: 2,
  outcome: "committed",
  review: { account: "hr-hc", access: "same", fields: ["password"] },
  result: { version: 2, ended: [] },
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
});
const serve = (operations: object) => {
  app = createAdminServer({
    operations: operations as InstanceOperations,
    instanceId: INSTANCE,
    token: TOKEN,
  });
  return (method: "GET" | "POST", path: string, body?: object) =>
    (app as FastifyInstance).inject({
      method,
      url: `/admin/v1${path}`,
      headers: { authorization: `Bearer ${TOKEN}`, "openconditions-instance": INSTANCE },
      ...(body ? { payload: body } : {}),
    });
};

it("gives out of a result what the contract describes, and nothing else it may hold", async () => {
  const secret = "a-secret-4711";
  const leaking = {
    ...decision,
    token: secret,
    review: {
      ...decision.review,
      values: { password: secret },
      change: {
        local: { "es-my-fuel": { domain: "fuel", region: "es", definition: { key: secret } } },
      },
    },
    result: { ...decision.result, refreshToken: secret },
  };
  const call = serve({
    decisions: async () => [leaking],
    decision: async () => leaking,
    repair: async () => leaking,
    requested: async () => undefined,
  });
  for (const answer of [
    await call("GET", "/decisions"),
    await call("GET", `/decisions/${DIGEST}`),
    await call("GET", `/attempts/${DIGEST}`),
    await call("POST", "/repair", who),
  ]) {
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.body).not.toContain(secret);
    expect(answer.body).toContain('"account":"hr-hc"');
  }
  const [shown] = (await call("GET", "/decisions")).json();
  expect(shown).toEqual({
    ...decision,
    review: {
      ...decision.review,
      change: { local: { "es-my-fuel": { domain: "fuel", region: "es" } } },
    },
  });
});

it("passes explicit cost acceptance to apply and reports which costs were accepted", async () => {
  const uncertainCost = ["No measurement for this feed"];
  const call = serve({
    requestFingerprint: sha256Hex,
    applied: async () => undefined,
    rememberApply: async () => {},
    apply: async (request: { uncertainCost?: true }) => ({
      ...decision,
      action: "apply",
      result: request.uncertainCost ? { uncertainCost } : {},
    }),
  });
  const payload = {
    ...who,
    expected: { digest: DIGEST, revision: 1 },
    change: { feeds: { "fr-irve-charging": {} } },
  };
  const first = await call("POST", "/apply", payload);
  expect(first.statusCode, first.body).toBe(200);
  expect(first.json().result).not.toHaveProperty("uncertainCost");
  const accepted = await call("POST", "/apply", { ...payload, uncertainCost: true });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(accepted.json().result).toMatchObject({ uncertainCost });
});

it("answers with no result that is not what the contract says", async () => {
  const call = serve({ decisions: async () => [{ ...decision, outcome: "a-secret-4711" }] });
  const answer = await call("GET", "/decisions");
  expect([answer.statusCode, answer.json().error]).toEqual([500, "internal"]);
  expect(answer.body).not.toContain("a-secret-4711");
});

it("says of an attempt whether it runs, what it came to, or that there is none", async () => {
  const request = "0123456789abcdef-page";
  let finish = (_: object) => {};
  let asked = 0;
  let recorded: object | undefined;
  const call = serve({
    requestFingerprint: sha256Hex,
    claimRequest: async () => recorded,
    requested: async () => recorded,
    repair: () => {
      asked += 1;
      return new Promise((done) => {
        finish = (value) => {
          recorded = value;
          done(value);
        };
      });
    },
  });
  const attempt = async () => (await call("GET", `/attempts/${request}`)).json();
  expect(await attempt()).toEqual({ state: "none" });
  const first = call("POST", "/repair", { ...who, request });
  await expect.poll(attempt).toEqual({ state: "running" });
  for (const other of [
    call("POST", "/repair", { ...who, actor: "other", request }),
    call("POST", "/repair", { ...who, reason: "changed", request }),
    call("POST", "/pause", { ...who, request, ids: ["a"] }),
  ]) {
    const answer = await other;
    expect([answer.statusCode, answer.json().error]).toEqual([409, "conflict"]);
  }
  // Sent again while it runs, and once it is over, it is the same attempt.
  const second = call("POST", "/repair", { ...who, request });
  await new Promise((done) => setTimeout(done, 20));
  finish({ ...decision, action: "repair", request });
  expect((await first).json()).toMatchObject({ id: 7, request });
  expect((await second).json()).toMatchObject({ id: 7 });
  expect(await attempt()).toMatchObject({ state: "decided", decision: { id: 7 } });
  expect((await call("POST", "/repair", { ...who, request })).json()).toMatchObject({ id: 7 });
  expect(asked).toBe(1);
});

it("releases local running entries after failure", async () => {
  const attempts = new Attempts();
  const failing = attempts.run(["a", "b"], "proof", () => Promise.reject(new Error("no")));
  expect([attempts.isRunning("a"), attempts.isRunning("b")]).toEqual([true, true]);
  await expect(failing).rejects.toThrow("no");
  expect([attempts.isRunning("a"), attempts.isRunning("b")]).toEqual([false, false]);
  expect(await attempts.run(["a"], "proof", async () => "yes")).toBe("yes");
});
