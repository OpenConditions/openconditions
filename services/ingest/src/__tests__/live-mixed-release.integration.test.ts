import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { HOST_PAIR } from "../releases/host.js";
import { type Release, sha256 } from "../releases/release.js";
import { liveService } from "./helpers/live-service.js";

/** A separate build with the same readers and an explicit retest of the installed pin. */
async function nextImage(directory: string, image: Release, execution: string) {
  const root = resolve(import.meta.dirname, "../..");
  const pair = { ...HOST_PAIR, core: "0.1.1", execution };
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
              .replace("core: service.version", `core: "${pair.core}"`)
              .replace('execution: "x1"', `execution: "${execution}"`),
          }));
          builder.onLoad({ filter: /importer-pins\.json$/ }, () => ({
            loader: "json",
            contents: JSON.stringify([
              { pair, sequence: image.manifest.sequence, digest: image.digest },
            ]),
          }));
        },
      },
    ],
  });
  const sequence = image.manifest.sequence + 1;
  await writeFile(
    join(dist, "release.json"),
    JSON.stringify({ ...image.manifest, sequence, testedHosts: [pair] }),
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
    const patch = await nextImage(directory, live.image, HOST_PAIR.execution);
    const first = live.launch("primary", {}, patch);
    await first.ready();
    expect(await selected(), first.log()).toBe(live.image.digest);
    expect(first.log()).toContain("the heavy process cannot take it up");
    await stop(first);
    await stop(worker);
    const upgraded = live.launch("heavy", {}, patch);
    await upgraded.ready();
    // Now both use the same Core patch. Only their execution revisions differ.
    const incompatible = live.launch("primary", {}, await nextImage(directory, live.image, "x2"));
    await incompatible.ready();
    expect(await selected(), incompatible.log()).toBe(live.image.digest);
    expect(incompatible.log()).toContain("the heavy process cannot take it up");
    await stop(incompatible);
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
