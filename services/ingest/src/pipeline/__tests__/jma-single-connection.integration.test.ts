import { createTestDatabase } from "@openconditions/test-database";
import { expect, test, vi } from "vitest";
import { JmaAcquisition } from "../jma-acquisition.js";
import { jmaDownloadStore } from "../jma-download-store.js";

test("one writer connection suffices for cold JMA reads and durable charges on failure", async () => {
  const db = await createTestDatabase({ pool: { max: 1 } });
  const at = "2026-11-07T01:00:00Z";
  const xml =
    '<feed xmlns="http://www.w3.org/2005/Atom"><updated>2026-11-07T01:00:00Z</updated></feed>';
  const fetcher = vi.fn<typeof fetch>(async () => new Response(xml));
  const read = (index: string) =>
    new JmaAcquisition(
      jmaDownloadStore(db.sql),
      "single",
      () => Date.parse(at),
      fetcher,
      async () => [{ address: "93.184.216.34", family: 4 }],
    ).read(`https://www.data.jma.go.jp/developer/xml/feed/${index}`, AbortSignal.timeout(10000));
  try {
    const responses = await Promise.all([read("eqvol.xml"), read("eqvol.xml")]);
    expect(responses.map((r) => r.toString())).toEqual([xml, xml]);
    expect(fetcher).toHaveBeenCalledOnce();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(read("extra.xml")).rejects.toThrow("JMA: HTTP 403");
    const [charge] =
      await db.sql`SELECT used,reserved FROM conditions.jma_budget WHERE egress='single'`;
    expect(Number(charge?.used)).toBe(Buffer.byteLength(xml));
    expect(Number(charge?.reserved)).toBe(8000000);
    expect(
      await db.sql`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()`,
    ).toHaveLength(0);
  } finally {
    await db.close();
  }
}, 30000);
