import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createTestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

let db: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  db = await createTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.close();
});

describe("a transaction whose connection the server closes", () => {
  test("rejects, and the client keeps serving rather than crashing on its rollback", async () => {
    const client = postgres(db.url, { max: 2, onnotice: () => {} });
    try {
      const transaction = client.begin(async (tx) => {
        const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        setTimeout(() => {
          void db.sql`SELECT pg_terminate_backend(${row!.pid})`.then(() => undefined);
        }, 200);
        await tx`SELECT pg_sleep(5)`;
      });
      // The server's own reason, admin_shutdown, not just that the connection closed.
      await expect(transaction).rejects.toMatchObject({ code: "57P01" });
      // The rollback the transaction sends on its way out must not reach a gone socket.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const [after] = await client<{ ok: number }[]>`SELECT 1 AS ok`;
      expect(after?.ok).toBe(1);
    } finally {
      await client.end();
    }
  }, 30_000);
});

describe("a tagged query's origin", () => {
  test("keeps nothing of the call that first ran it", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    // What a poll's write closes over: its drafts.
    const write = async (drafts: { n: number }[]) => {
      await db.sql.begin(async (tx) => {
        await tx`SELECT ${drafts.length}::int AS n`;
      });
      return new WeakRef(drafts);
    };
    const drafts = await write(Array.from({ length: 1000 }, (_, n) => ({ n })));
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    expect(drafts.deref()).toBeUndefined();
  });
});
