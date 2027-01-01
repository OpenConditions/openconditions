import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, expect, it, vi } from "vitest";
import { createAdminServer } from "../admin/server.js";
import { runInstanceCommand } from "../ops/instance.js";
import { encodeBundle } from "../releases/bundle.js";
import * as origin from "../releases/origin.js";
import {
  INSTANCE,
  IRVE,
  irveReader,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  WHO,
} from "./helpers/instance.js";

let t: TestInstance;
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
});

async function replacement() {
  t = await testInstance();
  await t.approve(IRVE);
  const release = testRelease(2, { readers: readers({ irve: irveReader("fixed") }) });
  const withdraw = [
    { digest: t.ctx.image.digest, reason: "misreads prices", at: "2027-01-01T00:00:00Z" },
  ];
  const bundle = await t.publisher.publish(release, { withdraw });
  return { bundle, incomplete: { ...bundle, content: new Map() }, release };
}

it.each(["check", "import"])(
  "reports a committed withdrawal even when %s cannot stage its release",
  async (method) => {
    const { bundle, incomplete, release } = await replacement();
    const token = "test".repeat(10);
    const app = createAdminServer({ operations: t.operations, instanceId: INSTANCE, token });
    const headers = { authorization: `Bearer ${token}`, "openconditions-instance": INSTANCE };
    const request = "intake-0123456789";
    const download = vi.spyOn(origin, "downloadBundle").mockResolvedValue(incomplete);
    const payload = await encodeBundle(incomplete);
    const submit = () =>
      method === "check"
        ? app.inject({
            method: "POST",
            url: "/admin/v1/check",
            headers,
            payload: { actor: "alex", reason: "replace", request },
          })
        : app.inject({
            method: "POST",
            url: `/admin/v1/import?actor=alex&reason=replace&request=${request}`,
            headers: { ...headers, "content-type": "application/octet-stream" },
            payload,
          });
    try {
      const response = await submit();
      expect(response.statusCode).toBe(200);
      const intake = response.json();
      expect(intake).toMatchObject({
        withdrawn: [t.ctx.image.digest],
        blocked: [IRVE],
        decision: { id: expect.any(Number), revision: 3 },
        request,
        stagingFailure: "invalid_content",
      });
      expect(intake.release).toBeUndefined();
      const found = await app.inject({
        method: "GET",
        url: `/admin/v1/attempts/${request}`,
        headers,
      });
      expect(found.json()).toMatchObject({
        state: "decided",
        decision: { action: "withdraw", outcome: "restricted", result: { intake } },
      });
      download.mockRejectedValue(new Error("offline"));
      expect((await submit()).json()).toEqual(intake);
      // The publisher owns the decision. Its receipt still belongs to this
      // caller's particular check or upload, including the incomplete bytes.
      const different = await app.inject({
        method: "POST",
        url: `/admin/v1/import?actor=alex&reason=replace&request=${request}`,
        headers: { ...headers, "content-type": "application/octet-stream" },
        payload: await encodeBundle(bundle),
      });
      expect([different.statusCode, different.json().error]).toEqual([409, "conflict"]);
      expect(await t.operations.import(bundle, WHO)).toMatchObject({
        release: { digest: release.digest },
        withdrawn: [],
      });
      expect((await t.operations.status()).revision).toBe(3);
    } finally {
      await app.close();
    }
  },
);

it("prints the restriction and failed staging in the CLI with a nonzero exit", async () => {
  const { incomplete } = await replacement();
  const path = join(t.directory, "missing.bundle");
  await writeFile(path, await encodeBundle(incomplete));
  const out: string[] = [];
  const code = await runInstanceCommand(["import", path], {
    env: {
      ...t.ctx.env,
      DATABASE_URL: t.db.url,
      OPENCONDITIONS_INSTANCE_ID: INSTANCE,
      OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
      OPENCONDITIONS_STATE_DIR: t.directory,
    },
    ask: async () => "",
    out: (s) => out.push(s),
    err: (s) => out.push(s),
  });
  expect(code).toBe(1);
  expect(out.join("\n")).toContain("Withdrawal committed at revision 3");
  expect(out.join("\n")).toContain("could not be staged");
  expect(out.join("\n")).toContain(IRVE);
}, 60000);

it("does not commit a restriction or a receipt for bad metadata", async () => {
  const { bundle } = await replacement();
  const who = { ...WHO, request: "refusal-0123456789" };
  await expect(t.operations.import({ ...bundle, metadata: new Map() }, who)).rejects.toThrow();
  expect(await t.operations.requested(who.request)).toBeUndefined();
  expect((await t.operations.status()).revision).toBe(2);
});

it("records a storage failure separately and never returns a database diagnostic", async () => {
  const { bundle } = await replacement();
  const who = { ...WHO, request: "storage-0123456789" };
  await t.sql`CREATE FUNCTION conditions.no_space() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'private diagnostic'; END $$`;
  await t.sql`CREATE TRIGGER no_space BEFORE INSERT ON conditions.importer_release
    FOR EACH ROW EXECUTE FUNCTION conditions.no_space()`;
  const result = await t.operations.import(bundle, who);
  expect(result).toMatchObject({
    stagingFailure: "storage",
    decision: { revision: 3 },
    blocked: [IRVE],
  });
  expect(JSON.stringify(result)).not.toContain("private diagnostic");
  expect((await t.operations.requested(who.request))?.result).toEqual({
    blocked: [IRVE],
    intake: result,
  });
});

it("keeps a withdrawal and unsupported host reason together for lookup", async () => {
  const { release } = await replacement();
  const who = { ...WHO, request: "unsupported-0123456789" };
  const unsupported = {
    ...release,
    bytes: Buffer.from(
      JSON.stringify({
        ...release.manifest,
        testedHosts: [{ ...release.manifest.testedHosts[0], core: "99.0.0" }],
      }),
    ),
  };
  const bundle = await t.publisher.publish(unsupported, {
    withdraw: [
      { digest: t.ctx.image.digest, reason: "misreads prices", at: "2027-01-01T00:00:00Z" },
    ],
  });
  const result = await t.operations.import(bundle, who);
  expect(result).toMatchObject({
    unsupported: expect.stringMatching(/not tested/),
    decision: { revision: 3 },
    blocked: [IRVE],
  });
  expect((await t.operations.requested(who.request))?.result).toEqual({
    blocked: [IRVE],
    intake: result,
  });
});
