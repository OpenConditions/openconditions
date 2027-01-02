import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { fingerprint } from "../authority/build.js";
import { CORE_VERSION, EXECUTION } from "../releases/host.js";
import { type Release, sha256 } from "../releases/release.js";
import { FUEL, STATIONS } from "./helpers/live-fuel.js";
import { liveService } from "./helpers/live-service.js";

/** A separate build with the same readers and an explicit retest of the installed pin. */
async function nextImage(directory: string, image: Release, execution: string) {
  const root = resolve(import.meta.dirname, "../..");
  const core = "0.1.1";
  const dist = join(directory, execution);
  await cp(join(root, "dist"), dist, {
    recursive: true,
    filter: (path) => !path.endsWith(".js") && !path.endsWith(".map"),
  });
  await build({
    entryPoints: [join(root, "src/index.ts")],
    outfile: join(dist, "index.js"),
    format: "esm",
    platform: "node",
    bundle: true,
    packages: "external",
    plugins: [
      {
        name: "replacement-host",
        setup(builder) {
          builder.onLoad({ filter: /releases\/host\.ts$/ }, async ({ path }) => ({
            loader: "ts",
            contents: (await readFile(path, "utf8"))
              .replace("string = service.version", `string = "${core}"`)
              .replace('EXECUTION = "x1"', `EXECUTION = "${execution}"`),
          }));
          builder.onLoad({ filter: /importer-pins\.json$/ }, () => ({
            loader: "json",
            contents: JSON.stringify([
              { core, sequence: image.manifest.sequence, digest: image.digest },
            ]),
          }));
        },
      },
    ],
  });
  const sequence = image.manifest.sequence + 1;
  await writeFile(
    join(dist, "release.json"),
    JSON.stringify({ ...image.manifest, sequence, testedHosts: [core] }),
  );
  return dist;
}

it("starts a fresh installation only on the primary", async () => {
  const source = await liveService();
  const fresh = await liveService({ succeeds: source });
  try {
    const unsealed = source.launch("heavy");
    expect(await unsealed.exited).toBe(1);
    expect(unsealed.log()).toContain("no sealed instance id");
    expect(await source.db.sql`SELECT 1 FROM conditions.instance_identity`).toHaveLength(0);
    expect(await source.db.sql`SELECT 1 FROM conditions.secrets_key_check`).toHaveLength(0);
    const worker = fresh.launch("heavy");
    expect(await worker.exited).toBe(1);
    expect(worker.log()).toContain("requires schema");
    expect(await fresh.db.sql`SELECT to_regnamespace('conditions') AS schema`).toEqual([
      { schema: null },
    ]);
    const primary = fresh.launch("primary");
    await primary.ready();
    await fresh.launch("heavy").ready();
    expect(await fresh.db.sql`SELECT instance_id FROM conditions.instance_identity`).toEqual([
      { instance_id: "live.example.org" },
    ]);
  } finally {
    await fresh.close();
    await source.close();
  }
}, 60_000);

it.each([EXECUTION, "x2"])(
  "checks an admitted heavy poll across the %s patch",
  async (execution) => {
    const live = await liveService();
    const directory = await mkdtemp(resolve(import.meta.dirname, "../../node_modules/.oc-poll-"));
    const [feed, host] = [FUEL, STATIONS];
    const original = resolve(import.meta.dirname, "../../dist");
    const attempt = async () =>
      (
        await live.db.sql`
    SELECT id, role, outcome, build, generation FROM conditions.source_poll_attempt
      WHERE source = ${feed} ORDER BY id DESC LIMIT 1`
      )[0];
    const release = live.provider.hold(host);
    try {
      live.provider.serve(
        host,
        await readFile(
          resolve(
            import.meta.dirname,
            "../../../../packages/fuel/src/__tests__/fixtures/minetur-stations.json",
          ),
        ),
      );
      const initial = live.launch("primary");
      await initial.ready();
      expect((await live.change("--approve", feed, "--role", `${feed}=heavy`)).code).toBe(0);
      initial.child.kill("SIGTERM");
      await initial.exited;

      const patch = await nextImage(directory, live.image, execution);
      const worker = live.launch("heavy");
      await worker.ready();
      await expect.poll(() => live.provider.waiting(host), { timeout: 75_000 }).toBe(1);
      const admitted = await attempt();
      expect(admitted).toMatchObject({
        role: "heavy",
        outcome: "running",
        build: `${CORE_VERSION}:sha256:${fingerprint(original)}`,
      });
      expect(fingerprint(patch)).not.toBe(fingerprint(original));
      const replacement = live.launch("primary", {}, patch);
      await replacement.ready();
      expect(worker.child.exitCode).toBeNull();
      if (execution === EXECUTION) expect(await attempt()).toEqual(admitted);
      release();
      await expect
        .poll(async () => (await attempt())?.["outcome"], { timeout: 15_000 })
        .toMatch(execution === EXECUTION ? /^(changed|validated_unchanged)$/ : /^superseded$/);
      expect((await attempt())?.["id"]).toEqual(admitted?.["id"]);
    } finally {
      await live.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  150_000,
);

it("keeps the previous release across a rolling patch until both binaries can read the same manifest", async () => {
  const live = await liveService();
  const directory = await mkdtemp(resolve(import.meta.dirname, "../../node_modules/.oc-mixed-"));
  const selected = async () =>
    (await live.db.sql`SELECT release FROM conditions.instance_state`)[0]?.["release"];
  const stop = async (process: ReturnType<typeof live.launch>) => {
    process.child.kill("SIGTERM");
    await process.exited;
  };
  try {
    const previous = live.launch("primary");
    await previous.ready();
    expect(await selected()).toBe(live.image.digest);
    await stop(previous);
    const worker = live.launch("heavy");
    await worker.ready();
    const patch = await nextImage(directory, live.image, EXECUTION);
    const first = live.launch("primary", {}, patch);
    await first.ready();
    expect(await selected(), first.log()).toBe(live.image.digest);
    expect(first.log()).toContain("the heavy process cannot take it up");
    await stop(first);
    await stop(worker);
    const upgraded = live.launch("heavy", {}, patch);
    await upgraded.ready();
    const next = live.launch("primary", {}, patch);
    await next.ready();
    expect(await selected(), next.log()).toBe(sha256(await readFile(join(patch, "release.json"))));
    await expect
      .poll(
        async () =>
          (
            await live.db.sql`SELECT release FROM conditions.ingest_role_lease WHERE role='heavy'`
          )[0]?.["release"],
        { timeout: 15_000 },
      )
      .toBe(await selected());
  } finally {
    await live.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
