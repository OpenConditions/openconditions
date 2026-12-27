import {
  generateInstanceKey,
  InMemoryNonceStore,
  recordPeerFailure,
  signMessage,
} from "@openconditions/federation";
import type postgres from "postgres";
import { expect, it, vi } from "vitest";
import { pullPeer } from "../puller.js";
import { registry } from "./record-fixtures.js";

vi.mock("@openconditions/federation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openconditions/federation")>()),
  loadPeerVersions: async () => ["1.0"],
  recordPeerFailure: vi.fn(),
}));

const now = "2026-07-01T12:00:00.000Z";

it.each([
  { page: null, error: "the page carries no cursor or no entries" },
  {
    page: {
      highWaterMark: "11.1",
      epoch: "journal",
      orderedItems: [],
      beyondWindow: true,
      archive: { builtAt: now, files: { feature: null } },
    },
    error: "the page names a malformed archive",
  },
])(
  "counts a signed malformed response as a schema failure when $error",
  async ({ page, error }) => {
    vi.clearAllMocks();
    const remote = await generateInstanceKey(now);
    const peer = {
      instanceId: "peer.example.org",
      actorUrl: "https://peer.example.org/.well-known/openconditions/actor.json",
      trustTier: 1 as const,
      pinnedKeys: [remote.keyId],
      pull: { filter: {} },
    };
    const sql = (async () => []) as unknown as postgres.Sql;
    const result = await pullPeer(sql, peer, {
      registry,
      localInstanceId: "local.example.org",
      signingKey: await generateInstanceKey(now),
      now: () => now,
      nonceStore: new InMemoryNonceStore(),
      fetchImpl: (async (input, init) => {
        const request = {
          method: "GET",
          url: String(input),
          headers: Object.fromEntries(new Headers(init?.headers)),
        };
        const body = Buffer.from(JSON.stringify(page));
        const signed = await signMessage({
          ...request,
          headers: { "content-type": "application/json" },
          body,
          keyId: remote.keyId,
          privateKey: remote.privateKey,
          isResponse: true,
          status: 200,
          request,
        });
        return new Response(new Uint8Array(body), { headers: signed.headers });
      }) as typeof fetch,
    });
    expect(result).toMatchObject({ error, pages: 0, cursor: "0.0", advanced: false });
    expect(recordPeerFailure).toHaveBeenCalledExactlyOnceWith(sql, peer.instanceId, "schema", now);
  },
);
