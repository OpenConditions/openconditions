import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateInstanceKey, type PeerRecord, syncRegistry } from "@openconditions/federation";
import type postgres from "postgres";
import { afterEach, expect, it, vi } from "vitest";
import { PeerBook } from "../peer-book.js";
import { RegistryDiscovery } from "../registry.js";

vi.mock("@openconditions/federation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openconditions/federation")>()),
  syncRegistry: vi.fn(),
}));

const syncedAt = "2026-07-12T11:59:00Z";
const targetsExpires = "2026-07-12T12:00:00Z";
const peer = (instanceId: string, key: string): PeerRecord => ({
  instanceId,
  actorUrl: `https://${instanceId}/.well-known/openconditions/actor.json`,
  pinnedKeys: [key],
  trustTier: 1,
});

afterEach(() => {
  vi.useRealTimers();
});

it.each(["sync", "restore"])(
  "expires registry pins at the first access after %s without another sync",
  async (source) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(syncedAt));
    const configured = peer("both.example.org", (await generateInstanceKey(syncedAt)).keyId);
    const extraKey = (await generateInstanceKey(syncedAt)).keyId;
    const other = peer("only.example.org", (await generateInstanceKey(syncedAt)).keyId);
    const discovered = [peer(configured.instanceId, extraKey), other];
    vi.mocked(syncRegistry).mockResolvedValue({
      syncedAt,
      targetsExpires,
      peers: discovered,
      entries: [],
      added: discovered.map((p) => p.instanceId),
      removed: [],
      changed: [],
      unchanged: [],
    });
    const sql = (async () => [
      {
        peer_instance_id: configured.instanceId,
        key_id: "learned-from-registry",
        anchor: extraKey,
      },
      {
        peer_instance_id: configured.instanceId,
        key_id: "learned-from-config",
        anchor: configured.pinnedKeys[0],
      },
    ]) as unknown as postgres.Sql;
    const cacheDir = await mkdtemp(join(tmpdir(), "oc-registry-expiry-"));
    const settings = {
      cacheDir,
      root: "root",
      metadataUrl: "https://registry.example.org/metadata",
      targetsUrl: "https://registry.example.org/targets",
    };
    try {
      const book = await PeerBook.load(sql, [configured]);
      const discovery = (target: PeerBook) =>
        new RegistryDiscovery(target, settings, "self.example.org", fetch);
      await discovery(source === "sync" ? book : new PeerBook([])).sync(syncedAt);
      if (source === "restore")
        expect(await discovery(book).restore(syncedAt)).toMatchObject({ status: "restored" });
      vi.setSystemTime(Date.parse(targetsExpires) - 1);
      expect(book.find(other.instanceId)).toBeDefined();
      expect(book.find(configured.instanceId)?.pinnedKeys).toContain("learned-from-registry");
      const [, upkeep] = book.forExchange("pinned");
      const [pull] = book.forExchange("all");
      expect(upkeep?.pinnedKeys).toEqual(other.pinnedKeys);
      expect(pull?.pinnedKeys).toContain(extraKey);
      vi.setSystemTime(new Date(targetsExpires));
      if (source === "sync") expect(book.all()).toHaveLength(1);
      else expect(book.find(other.instanceId)).toBeUndefined();
      expect(upkeep?.pinnedKeys).toEqual([]);
      expect(pull?.pinnedKeys).toEqual([...configured.pinnedKeys, "learned-from-config"]);
      expect(book.discovered()).toEqual([]);
      expect(book.pinned()).toEqual([configured]);
      expect(book.find(configured.instanceId)?.pinnedKeys).toEqual([
        ...configured.pinnedKeys,
        "learned-from-config",
      ]);
      expect([...book.learned(configured.instanceId).keys()]).toEqual(["learned-from-config"]);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  },
);
