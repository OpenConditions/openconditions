import { connect } from "node:net";
import { Readable } from "node:stream";
import { closeServer } from "@openconditions/core/server";
import Fastify, { type FastifyInstance } from "fastify";
import { expect, it, onTestFinished } from "vitest";

/** An answer of more than the buffers between the two ends hold. */
const large = () =>
  Readable.from(
    (function* () {
      for (let i = 0; i < 1024; i++) yield Buffer.alloc(64 * 1024);
    })(),
  );

async function serving(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  return (app.server.address() as { port: number }).port;
}

/** Asks for `path` and never reads what comes. */
async function asksAndReadsNothing(port: number, path: string) {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  socket.pause();
  onTestFinished(() => void socket.destroy());
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: test\r\n\r\n`);
  return socket;
}

it("ends a service within its bound though a client leaves a large answer unread", async () => {
  const app = Fastify();
  let answered = () => {};
  const asked = new Promise<void>((resolve) => {
    answered = resolve;
  });
  app.get("/large", async (_req, reply) => {
    answered();
    return reply.send(large());
  });
  await asksAndReadsNothing(await serving(app), "/large");
  await asked;
  const began = performance.now();
  await closeServer(app, 200);
  expect(performance.now() - began).toBeGreaterThan(150);
  expect(performance.now() - began).toBeLessThan(2_000);
});

it("answers what is under way, and keeps its connection for no other request", async () => {
  const app = Fastify();
  let asked = () => {};
  const arrived = new Promise<void>((resolve) => {
    asked = resolve;
  });
  app.get("/slow", async () => {
    asked();
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { done: true };
  });
  const port = await serving(app);
  const answer = fetch(`http://127.0.0.1:${port}/slow`).then((res) => res.json());
  await arrived;
  const began = performance.now();
  await closeServer(app, 30_000);
  expect(performance.now() - began).toBeLessThan(5_000);
  await expect(answer).resolves.toEqual({ done: true });
});
