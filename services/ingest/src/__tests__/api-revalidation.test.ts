import Fastify from "fastify";
import { expect, it, onTestFinished } from "vitest";
import { mustRevalidate, registerRevalidation } from "../api/revalidation.js";
import { registerScope } from "../api/scope.js";

const TOKEN = "operator-token-of-the-revalidation-suite-012345";
let answer: { records: string[] } = { records: ["a"] };

function serve() {
  const app = Fastify();
  onTestFinished(() => app.close());
  registerScope(app, TOKEN);
  registerRevalidation(app);
  // Both groups of routes ask for it.
  registerRevalidation(app);
  app.get("/records", async (_req, reply) => {
    mustRevalidate(reply);
    return reply.send(answer);
  });
  app.get("/gone", async (_req, reply) => {
    mustRevalidate(reply);
    return reply.status(404).send({ error: "no such record" });
  });
  return app;
}

it("lets a cache keep an answer, never use it unasked, and sends nothing that did not change", async () => {
  const app = serve();
  const first = await app.inject("/records");
  expect(first.headers["cache-control"]).toBe("public, no-cache");
  const etag = first.headers.etag as string;
  expect(etag).toMatch(/^"[\w-]+"$/);
  for (const held of [etag, `W/${etag}`, `"other", ${etag}`]) {
    const again = await app.inject({ url: "/records", headers: { "if-none-match": held } });
    expect([again.statusCode, again.body, again.headers.etag], held).toEqual([304, "", etag]);
  }
  // What was withdrawn is gone from the next answer, however young the copy.
  answer = { records: [] };
  const withdrawn = await app.inject({ url: "/records", headers: { "if-none-match": etag } });
  expect([withdrawn.statusCode, withdrawn.json()]).toEqual([200, { records: [] }]);
});

it("tags neither what the operator reads nor a refusal", async () => {
  const app = serve();
  const headers = { authorization: `Bearer ${TOKEN}`, "if-none-match": "*" };
  const operator = await app.inject({ url: "/records", headers });
  expect(operator.statusCode).toBe(200);
  expect(operator.headers["cache-control"]).toBe("private, no-store");
  expect(operator.headers.etag).toBeUndefined();
  const gone = await app.inject({ url: "/gone", headers: { "if-none-match": "*" } });
  expect([gone.statusCode, gone.headers.etag]).toEqual([404, undefined]);
});
