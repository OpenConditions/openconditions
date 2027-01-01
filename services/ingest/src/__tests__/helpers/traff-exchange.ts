import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Registry } from "@openconditions/model";
import Fastify from "fastify";
import type postgres from "postgres";
import { registerTraffSubscriptions } from "../../api/traff-subscriptions.js";

/** Generate real HTTP responses for the independent readers. Only the database is a stand-in. */
export async function writeTraffExchange(
  dir: string,
  registry: Registry,
  at: Date,
  record: Record<string, unknown>,
  inventory: Record<string, unknown>[],
) {
  const first = {
    ...record,
    validity: { status: "active", start: "2026-09-06T08:00:00Z" },
    provenance: { ...(record["provenance"] as object), attribution: { license: "CC0-1.0" } },
  };
  const east = {
    ...first,
    id: "oc:situation:interop:east",
    location: {
      geometry: {
        type: "LineString",
        coordinates: [
          [7.2, 51.25],
          [7.3, 51.25],
        ],
      },
    },
  };
  let rows: Record<string, unknown>[] = [first, east];
  // The bounded reader consumes the query through forEach before awaiting completion.
  // TraFF only reads this instance's own situations.
  const sql = {
    begin: (_mode: string, run: (tx: unknown) => unknown) =>
      run({
        unsafe: (query: string) =>
          query.includes("FROM conditions.situation s") ? rows.map((record) => ({ record })) : [],
      }),
  } as unknown as postgres.Sql;
  const app = Fastify();
  registerTraffSubscriptions(app, { sql, now: () => at, deps: { registry } });
  async function send(name: string, payload: string) {
    const res = await app.inject({
      method: "POST",
      url: "/traff.xml",
      headers: { "content-type": "application/xml" },
      payload,
    });
    if (res.statusCode !== 200) throw new Error(`TraFF ${name} returned HTTP ${res.statusCode}`);
    await writeFile(join(dir, `${name}.xml`), res.body);
    return res.body;
  }
  async function download(name: string) {
    const res = await app.inject("/traff/comaps.xml?bbox=51,6,52,7");
    if (res.statusCode !== 200) throw new Error(`TraFF ${name} returned HTTP ${res.statusCode}`);
    await writeFile(join(dir, `${name}.xml`), res.body);
  }
  try {
    await download("download");
    await send("capabilities", '<request operation="GET_CAPABILITIES"/>');
    const filter = await readFile(join(dir, "comaps-filter.xml"), "utf8");
    const xml = await send(
      "subscribe",
      `<request operation="SUBSCRIBE"><filter_list>${filter}</filter_list></request>`,
    );
    const id = xml.match(/subscription_id="([^"]+)"/)?.[1];
    if (!id) throw new Error("Missing subscription ID");
    const clientRequest = async (name: string) =>
      (await readFile(join(dir, `java-${name}.xml`), "utf8")).replace("SESSION", id);
    const poll = await clientRequest("poll");
    await send("unchanged", poll);
    await send("change", await clientRequest("change"));
    rows = [east];
    await send("withdrawn", poll);
    rows = [first, east];
    await send("restored", poll);
    at = new Date(at.getTime() + 3600_000);
    await send("expired", poll);
    rows = inventory.map((item) => ({ ...item, provenance: first.provenance }));
    await download("comaps-inventory");
  } finally {
    await app.close();
  }
}
