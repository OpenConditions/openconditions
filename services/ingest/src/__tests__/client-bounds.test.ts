import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import { productionRegistry } from "@openconditions/model-registry";
import Fastify, { type FastifyInstance } from "fastify";
import type postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { answerDeadlineMs, costOf, MOST_WAITING, ROUTE_BOUNDS } from "../api/bounds.js";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { aside, registerClientBounds } from "../client-bounds.js";
import { FeedStatusStore } from "../feed-status.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { RateLimiter, registerRateLimit } from "../rate-limit.js";
import { registerStatusRoute } from "../status-route.js";
import { REPO_CATALOG } from "./helpers/catalog.js";

const TOKEN = "operator-token-of-the-bounds-suite-0123456789";
const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function server(options: { max?: number; answerBytes?: number; atWork?: number } = {}) {
  const app = Fastify();
  apps.push(app);
  const limiter = new RateLimiter({ max: options.max ?? 1_000, windowMs: 60_000, now: () => 0 });
  registerScope(app, TOKEN);
  registerRateLimit(app, limiter);
  registerClientBounds(app, {
    limiter,
    atWork: options.atWork ?? 2,
    ...(options.answerBytes ? { answerBytes: options.answerBytes } : {}),
  });
  const get = (url: string, remoteAddress = "192.0.2.1", headers: Record<string, string> = {}) =>
    app.inject({ url, remoteAddress, headers });
  return { app, get, limiter };
}

/** Work that goes on until it is let go, counting how much of it there is. */
function work() {
  const waiting: (() => void)[] = [];
  return {
    get running() {
      return waiting.length;
    },
    run: () => new Promise<void>((resolve) => waiting.push(resolve)),
    finish: (n = 1) => {
      for (const done of waiting.splice(0, n)) done();
    },
  };
}
const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("the bounds of the public routes", () => {
  it("name every route there is, and none there is not", async () => {
    const app = Fastify();
    apps.push(app);
    const routes = new Set<string>();
    app.addHook("onRoute", ({ url }) => void routes.add(url));
    registerStatusRoute(app, {} as never);
    registerPublishRoutes(app, {} as postgres.Sql, new FeedStatusStore(), REPO_CATALOG);
    registerApiRoutes(app, {} as postgres.Sql, { registry: productionRegistry() });
    await app.ready();
    expect([...routes].sort()).toEqual(Object.keys(ROUTE_BOUNDS).sort());
  });

  it("make a route nobody thought of the dearest, and folding dearer than reading", () => {
    expect(costOf("/new", {})).toBe(Math.max(...Object.values(ROUTE_BOUNDS).map((b) => b.cost)));
    expect(costOf("/situations", { dedupe: "1" })).toBeGreaterThan(costOf("/situations", {}));
    expect(costOf("/status", {})).toBe(0);
  });
});

describe("a client's requests", () => {
  it("are worked on a few at a time, and do not keep another's waiting", async () => {
    const { app, get } = server();
    const busy = work();
    app.get("/situations", async () => {
      await busy.run();
      return { records: [] };
    });
    const own = Array.from({ length: 5 }, () => get("/situations"));
    await turn();
    expect(busy.running).toBe(2);
    const other = get("/situations", "192.0.2.2");
    const operator = get("/situations", "192.0.2.1", { authorization: `Bearer ${TOKEN}` });
    await turn();
    expect(busy.running).toBe(4);
    for (let left = 5; left > 0; left--) {
      busy.finish(4);
      await turn();
    }
    const answers = await Promise.all([...own, other, operator]);
    expect(answers.map(({ statusCode }) => statusCode)).toEqual(Array(7).fill(200));
  });

  it("are refused once the line is full", async () => {
    const { app, get } = server();
    const busy = work();
    app.get("/situations", async () => {
      await busy.run();
      return {};
    });
    const all = Array.from({ length: MOST_WAITING + 3 }, () => get("/situations"));
    await turn();
    for (let left = MOST_WAITING; left > 0; left -= 2) {
      busy.finish(2);
      await turn();
    }
    const codes = (await Promise.all(all)).map(({ statusCode }) => statusCode);
    expect(codes.filter((code) => code === 429)).toHaveLength(3);
    expect((await Promise.all([get("/none"), get("/none")])).map((r) => r.statusCode)).toEqual([
      404, 404,
    ]);
  });

  it("keep no place while they wait for a publisher", async () => {
    const { app, get } = server({ atWork: 1 });
    const publisher = work();
    const log: string[] = [];
    app.get("/features", async (req) => {
      await aside(req, publisher.run);
      log.push("features");
      return {};
    });
    app.get("/situations", async () => {
      log.push("situations");
      return {};
    });
    const waiting = get("/features");
    await turn();
    expect((await get("/situations")).statusCode).toBe(200);
    publisher.finish();
    expect((await waiting).statusCode).toBe(200);
    expect(log).toEqual(["situations", "features"]);
  });

  it("cost what they answer, too", async () => {
    const { app, get } = server({ max: 20 });
    app.get("/situations", async () => "x".repeat(20 * 1024 * 1024));
    app.get("/traff.xml", async () => "small");
    // One for the request and ten for its answer.
    for (const code of [200, 200, 429]) {
      expect((await get("/situations")).statusCode).toBe(code);
    }
    for (const code of [200, 200, 200, 200, 429]) {
      expect((await get("/traff.xml", "192.0.2.2")).statusCode).toBe(code);
    }
  });
});

describe("the answers a client does not take in", () => {
  const MB = 1024 * 1024;

  it("are held up to a share of what there is for all, and refused beyond", async () => {
    const { app } = server({ answerBytes: 64 * MB, atWork: 8 });
    app.get("/situations", async () => "x".repeat(12 * MB));
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const ask = () =>
      new Promise<{ status: string; close: () => void }>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write("GET /situations HTTP/1.1\r\nHost: x\r\n\r\n");
        });
        socket.on("error", reject);
        socket.once("readable", () => {
          const head = (socket.read(12) as Buffer).toString();
          // From here on it reads nothing more.
          resolve({ status: head, close: () => socket.destroy() });
        });
      });
    const first = await ask();
    const second = await ask();
    expect([first.status, second.status]).toEqual(["HTTP/1.1 200", "HTTP/1.1 503"]);
    first.close();
    await turn();
    const third = await ask();
    expect(third.status).toBe("HTTP/1.1 200");
    for (const { close } of [second, third]) close();
  });

  it("have the time a slow line needs, and no more", () => {
    expect(answerDeadlineMs(0)).toBe(30_000);
    expect(answerDeadlineMs(32 * MB)).toBeLessThan(20 * 60_000);
  });
});
