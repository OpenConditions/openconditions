import { SecretsKey } from "@openconditions/core/server";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_BASE, ADMIN_ROUTES } from "../admin/routes.js";
import { createAdminServer } from "../admin/server.js";
import { readMeasured } from "../capacity/measured.js";
import { retainedMaterial } from "../instance/material.js";
import { PRESET_NAMES } from "../instance/presets.js";
import { readContents } from "../setup/contents.js";
import { openSetup } from "../setup/file.js";
import { GEONET, INSTANCE, IRVE, testInstance, WHO } from "./helpers/instance.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

/**
 * What the operator's own tools give out: how the instance is set up and how
 * much it holds, never what a source said. Whoever may administer an instance need
 * not be allowed to read its data, and a setup export leaves the host.
 */
const TOKEN = "management-".padEnd(40, "m");
/** In the id, the text and the place of the one record there is. */
const MARKS = ["quake-51a9", "Tremor near 8c32", "174.7654321"];
const KEY = SecretsKey.parse("7".repeat(64));

/** What an instance that never had another release has none of. */
const ABSENT: Readonly<Record<string, number>> = { rollback: 422 };

let t: Awaited<ReturnType<typeof testInstance>>;
let app: FastifyInstance;

const get = async (path: string) => {
  const res = await app.inject({
    method: "GET",
    url: `${ADMIN_BASE}${path}`,
    headers: { authorization: `Bearer ${TOKEN}`, "openconditions-instance": INSTANCE },
  });
  return [res.statusCode, res.body] as const;
};

beforeAll(async () => {
  t = await testInstance();
  await t.apply({ feeds: { [GEONET]: {} } });
  const headline = [{ lang: "en", text: "Tremor near 8c32" }];
  const draft = situationDraft("quake-51a9", { headline }, GEONET);
  const location = draft["location"] as Record<string, unknown>;
  location["geometry"] = { type: "Point", coordinates: [174.7654321, -41.2] };
  location["extent"] = "point";
  await writeSituations(t.sql, GEONET, [draft]);
  const [row] = await t.sql`SELECT record::text AS record FROM conditions.situation`;
  for (const mark of MARKS) expect(row!["record"]).toContain(mark);
  app = createAdminServer({
    operations: t.operations,
    instanceId: INSTANCE,
    token: TOKEN,
    limits: { requests: 1_000, guesses: 1_000 },
  });
}, 60_000);
afterAll(async () => {
  await app?.close();
  await t?.close();
});

describe.each(["granted", "denied"])("with the source's display %s", (state) => {
  beforeAll(async () => {
    if (state === "denied") await t.operations.deny({ ...WHO, ids: [GEONET], uses: ["display"] });
  }, 30_000);

  it("no read of the administration API holds anything of a record", async () => {
    const applied = (await t.operations.decisions(50)).flatMap(({ preview }) => preview ?? []);
    const given: Readonly<Record<string, string>> = {
      id: GEONET,
      kind: PRESET_NAMES[0]!,
      preview: applied[0]!,
      key: applied[0]!,
    };
    const paths = ADMIN_ROUTES.filter(({ method }) => method === "GET").map(({ path }) =>
      path.replace(/\{(\w+)\}/g, (_, name: string) => given[name] ?? name),
    );
    expect(paths).toContain(`/feeds/${GEONET}`);
    for (const path of paths) {
      const [status, body] = await get(path);
      expect([path, status]).toEqual([path, ABSENT[path.split("/")[1]!] ?? 200]);
      for (const mark of MARKS) expect(body).not.toContain(mark);
    }
  }, 30_000);

  it("a preview counts what is there and shows none of it", async () => {
    const preview = JSON.stringify(
      await t.operations.preview({ feeds: { [GEONET]: null, [IRVE]: {} } }),
    );
    const measured = (await readMeasured(t.sql, [GEONET])).feeds.get(GEONET);
    const kept = await retainedMaterial(t.sql, GEONET);
    expect(measured).toMatchObject({ records: 1 });
    expect(kept).toMatchObject({ situations: 1 });
    for (const text of [preview, JSON.stringify(measured), JSON.stringify(kept)]) {
      for (const mark of MARKS) expect(text).not.toContain(mark);
    }
  }, 30_000);

  it("a setup export carries the rights in force and no record", async () => {
    const { file } = await t.operations.exportSetup(KEY);
    const opened = await openSetup(KEY, file);
    const contents = readContents(opened.contents, opened.header.schema);
    const source = contents?.sections.sources.find(({ id }) => id === GEONET);
    const { denied } = source!["effective_policy"] as { denied: string[] };
    expect(denied).toEqual(state === "denied" ? ["display"] : []);
    for (const mark of MARKS) expect(JSON.stringify(contents)).not.toContain(mark);
  }, 30_000);
});
