import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SecretsKey, sealInstanceId, sealSecretsKeyCheck } from "@openconditions/core/server";
import { generateInstanceKey } from "@openconditions/federation";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { routeActor } from "./actor-fixtures.js";

const serviceDir = resolve(import.meta.dirname, "../..");
let db: TestDatabase;
let service: ChildProcess | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  await sealInstanceId(db.sql, routeActor().instanceId);
  await sealSecretsKeyCheck(db.sql, SecretsKey.parse(TEST_SECRETS_KEY));
}, 120_000);
afterEach(() => {
  service?.kill("SIGKILL");
});
afterAll(async () => {
  await db?.close();
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, "close");
  return port;
}

/** Connections the service holds, by what they are for. */
const connections = async () =>
  (
    await db.sql<{ name: string }[]>`
      SELECT DISTINCT application_name AS name FROM pg_stat_activity
       WHERE datname = current_database() AND application_name LIKE 'openconditions-federation-%'
       ORDER BY 1`
  ).map(({ name }) => name.replace("openconditions-federation-", ""));

it.each([
  ["nothing of", [], ["api", "lock"]],
  [
    "a source of",
    [{ source: "nl-events", coverage: { situation: "current" } }],
    ["api", "control", "lock"],
  ],
])(
  "serves with a peer it receives %s, and ends when asked to",
  async (_what, receive, held) => {
    const port = await freePort();
    const { keyId } = await generateInstanceKey(new Date().toISOString());
    const peer = {
      instanceId: "peer.example.net",
      // An address the egress guard refuses before anything is sent.
      actorUrl: "https://127.0.0.1:1/.well-known/openconditions/actor.json",
      trustTier: 1,
      pinnedKeys: [keyId],
      receive,
    };
    service = spawn(process.execPath, [resolve(serviceDir, "dist/main.js")], {
      cwd: serviceDir,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        PATH: process.env["PATH"] ?? "",
        HOST: "127.0.0.1",
        PORT: String(port),
        DATABASE_URL: db.url,
        OPENCONDITIONS_INSTANCE_ID: routeActor().instanceId,
        OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
        OPENCONDITIONS_FEDERATION_ENABLED: "true",
        OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(routeActor()),
        OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify([peer]),
      },
    });
    let said = "";
    service.stderr?.on("data", (chunk: Buffer) => {
      said += chunk.toString();
    });
    const status = async () => {
      for (let i = 0; i < 100 && service?.exitCode === null; i += 1) {
        const res = await fetch(`http://127.0.0.1:${port}/status`).catch(() => undefined);
        if (res !== undefined) return res.json();
        await delay(100);
      }
      throw new Error(`the service did not start: ${said}`);
    };
    expect(await status()).toMatchObject({ status: "ok", federation: true });
    // A turn of every timer that runs each second.
    await delay(1500);
    expect(await connections()).toEqual(held);
    const ended = once(service, "exit");
    service.kill("SIGTERM");
    expect(await ended).toEqual([0, null]);
    expect(await connections()).toEqual([]);
  },
  30_000,
);
