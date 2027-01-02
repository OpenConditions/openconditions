/**
 * The service as it ships, in processes of its own, against a provider double.
 * Everything but the name lookup and the socket is real. Test-only.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { IngestRole } from "@openconditions/core/server";
import {
  createTestDatabase,
  ensurePostgis,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import { LEASE_TIMING } from "../../authority/lease.js";
import type { Bundle } from "../../releases/bundle.js";
import { encodeBundle } from "../../releases/bundle.js";
import { RELEASE_ORIGIN } from "../../releases/origin.js";
import { directoryRelease, type Release, sha256 } from "../../releases/release.js";
import { TRUST_ROOT } from "../../releases/trust.js";
import { TestPublisher } from "./releases.js";

const DIST = resolve(import.meta.dirname, "../../../dist");

/** Loaded before the service: every public name resolves, and every request goes to the double. */
const PRELOAD = `
import dns from "node:dns/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
const lookup = dns.lookup;
dns.lookup = async (host, opts) =>
  /^(localhost|127\\.)/.test(host) ? lookup(host, opts) : [{ address: "93.184.216.34", family: 4 }];
syncBuiltinESMExports();
const fake = new URL("./undici.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (specifier !== "undici" || context.parentURL === fake) return resolved;
    process.env.REAL_UNDICI = resolved.url;
    return { ...resolved, url: fake, format: "module", shortCircuit: true };
  },
});
`;
const UNDICI = `
const real = await import(process.env.REAL_UNDICI);
export const { Agent, buildConnector, setGlobalDispatcher, interceptors, request, FormData, Headers, Response } = real;
export const fetch = (input, init = {}) => {
  const url = new URL(process.env.PROVIDER_DOUBLE);
  url.searchParams.set("url", String(input?.url ?? input));
  return real.fetch(url, { headers: init.headers, signal: init.signal });
};
`;

/** One request the double was sent, and how it was answered. */
interface Asked {
  url: string;
  at: number;
  conditional: boolean;
  status: number;
  /** The `X-Api-Key` it came with. */
  key?: string;
}

/** Answers for publishers: each address has one body, an ETag of it, and can be held up. */
class ProviderDouble {
  readonly asked: Asked[] = [];
  readonly #bodies = new Map<string, Buffer>();
  readonly #held = new Map<string, (() => void)[]>();
  readonly #server: Server;
  /** Where it listens. */
  url = "";

  constructor() {
    this.#server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://double").searchParams.get("url") ?? "";
      const key = req.headers["x-api-key"];
      const answer = () =>
        this.#answer(
          url,
          req.headers["if-none-match"],
          res,
          typeof key === "string" ? key : undefined,
        );
      const waiting = [...this.#held].find(([part]) => url.includes(part))?.[1];
      if (waiting) waiting.push(answer);
      else answer();
    });
  }

  #answer(url: string, etag: string | undefined, res: ServerResponse, key?: string): void {
    const body = [...this.#bodies].find(([part]) => url.includes(part))?.[1];
    const tag = body && `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
    const status = body === undefined ? 404 : etag === tag ? 304 : 200;
    this.asked.push({
      url,
      at: Date.now(),
      conditional: etag !== undefined,
      status,
      ...(key === undefined ? {} : { key }),
    });
    res.writeHead(status, tag ? { etag: tag } : {});
    res.end(status === 200 ? body : undefined);
  }

  async listen(): Promise<void> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/`;
  }

  /** Has every address that contains `part` answer with `body`. */
  serve(part: string, body: Buffer): void {
    this.#bodies.set(part, body);
  }

  /** Leaves the addresses that contain `part` without an answer until they are let go. */
  hold(part: string): () => void {
    const waiting: (() => void)[] = [];
    this.#held.set(part, waiting);
    return () => {
      this.#held.delete(part);
      for (const answer of waiting) answer();
    };
  }

  /** How many requests to the held addresses wait for an answer now. */
  waiting(part: string): number {
    return this.#held.get(part)?.length ?? 0;
  }

  to(part: string): Asked[] {
    return this.asked.filter(({ url }) => url.includes(part));
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

/** One process of the service. */
interface ServiceProcess {
  child: ChildProcess;
  exited: Promise<unknown>;
  log: () => string;
  /** Settles once it listens; throws with its log when it ends before. */
  ready: () => Promise<void>;
  get: (path: string, headers?: Record<string, string>) => Promise<Response>;
}

export interface LiveService {
  db: TestDatabase;
  provider: ProviderDouble;
  publisher: TestPublisher;
  directory: string;
  /** What the image under test carries. */
  image: Release;
  launch(role: IngestRole, env?: NodeJS.ProcessEnv, dist?: string): ServiceProcess;
  /** Runs the operator's command, and returns what it printed with its exit code. */
  instance(...args: string[]): Promise<{ code: number; out: string; err: string }>;
  /** Runs the command from a separate package against an empty execution cache. */
  raw(dist: string, ...args: string[]): Promise<{ code: number; out: string; err: string }>;
  /** Previews a change on the command line and applies it with what the preview printed. */
  change(...args: string[]): Promise<{ code: number; decision: Record<string, unknown> }>;
  /** Writes a bundle with only what the image does not have, and says where. */
  save(bundle: Bundle): Promise<string>;
  /** Has the instance import such a bundle. */
  offer(bundle: Bundle): Promise<void>;
  /** Waits for the lease of a process that is gone to lapse and allow a successor. */
  lapse(role: IngestRole): Promise<void>;
  close(): Promise<void>;
}

/**
 * An installation of the service. One that `succeeds` another is the same
 * instance, asking the same publishers, on volumes nobody used and a database that
 * nobody used either, or one restored from a backup of the other's as it is now (`restored`).
 */
export async function liveService({
  succeeds,
  restored = false,
}: {
  succeeds?: LiveService;
  restored?: boolean;
} = {}): Promise<LiveService> {
  const db = await createTestDatabase(
    succeeds === undefined ? {} : restored ? { copyOf: succeeds.db } : { empty: true },
  );
  if (succeeds && !restored) await ensurePostgis(db.url);
  const directory = await mkdtemp(join(tmpdir(), "oc-live-"));
  const provider = succeeds?.provider ?? new ProviderDouble();
  if (!succeeds) await provider.listen();
  const publisher = succeeds?.publisher ?? new TestPublisher();
  const image = await directoryRelease(DIST);
  await writeFile(join(directory, "preload.mjs"), PRELOAD);
  await writeFile(join(directory, "undici.mjs"), UNDICI);
  await writeFile(join(directory, "root.json"), publisher.trustRoot);
  const env = {
    PATH: process.env["PATH"],
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    PORT: "0",
    DATABASE_URL: db.url,
    PROVIDER_DOUBLE: provider.url,
    OPENCONDITIONS_INSTANCE_ID: "live.example.org",
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_RAW_DIR: join(directory, "raw"),
    OPENCONDITIONS_ARCHIVE_DIR: join(directory, "archive"),
    SEGMENT_REBUILD_CRON: "off",
    ARCHIVE_CRON: "off",
    [TRUST_ROOT]: join(directory, "root.json"),
    // Nothing here may reach a publisher by accident.
    [RELEASE_ORIGIN]: "https://nowhere.invalid/bundle",
  };
  const processes: ServiceProcess[] = [];
  /** Writes a bundle with only what the image does not have. */
  const save = async (bundle: Bundle) => {
    const shipped = new Set(
      [...image.manifest.artifacts, ...image.manifest.files].map(({ digest }) => digest),
    );
    const content = new Map([...bundle.content].filter(([digest]) => !shipped.has(digest)));
    const path = join(directory, `bundle-${Date.now()}`);
    await writeFile(path, await encodeBundle({ ...bundle, content }));
    return path;
  };
  const run = (script: string, args: readonly string[], over: NodeJS.ProcessEnv, dist = DIST) =>
    spawn(
      process.execPath,
      ["--import", pathToFileURL(join(directory, "preload.mjs")).href, join(dist, script), ...args],
      { cwd: directory, env: { ...env, ...over } },
    );
  const output = async (child: ReturnType<typeof run>) => {
    const text = { out: "", err: "" };
    child.stdout.on("data", (chunk) => {
      text.out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      text.err += chunk;
    });
    const [code] = await once(child, "close");
    return { code: Number(code), ...text };
  };
  const service: LiveService = {
    db,
    provider,
    publisher,
    directory,
    image,
    launch(role, over = {}, dist) {
      const child = run(
        "index.js",
        [],
        {
          OPENCONDITIONS_INGEST_ROLE: role,
          OPENCONDITIONS_STATE_DIR: join(directory, role),
          ...over,
        },
        dist,
      );
      let log = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk) => {
          log += chunk;
        });
      }
      const url = () => log.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      const launched: ServiceProcess = {
        child,
        exited: once(child, "close").then(([code]) => code),
        log: () => log,
        async ready() {
          const deadline = Date.now() + 20_000;
          while (url() === undefined) {
            if (child.exitCode !== null || Date.now() > deadline) throw new Error(log);
            await new Promise((done) => setTimeout(done, 50));
          }
        },
        get: (path, headers = {}) =>
          fetch(`${url()}${path}`, { headers, signal: AbortSignal.timeout(10_000) }),
      };
      processes.push(launched);
      return launched;
    },
    async instance(...args) {
      const child = run("instance.js", args, { OPENCONDITIONS_STATE_DIR: join(directory, "cli") });
      return output(child);
    },
    async raw(dist, ...args) {
      const cache = await mkdtemp(join(directory, "raw-cli-"));
      return output(run("raw.js", args, { OPENCONDITIONS_STATE_DIR: cache }, dist));
    },
    async change(...args) {
      const shown = await service.instance("preview", "--json", ...args);
      const preview = JSON.parse(shown.out || "{}") as {
        token?: string;
        capacity?: { uncertain: string[] };
        release?: { to: { publisher?: string }; code: { digest: string }[] };
      };
      if (preview.token === undefined) throw new Error(shown.err);
      const { to, code = [] } = preview.release ?? {};
      const applied = await service.instance(
        "apply",
        "--json",
        ...args,
        "--preview",
        preview.token,
        "--reason",
        "a live test",
        ...(preview.capacity?.uncertain.length ? ["--accept-uncertain-cost"] : []),
        ...(code.length > 0
          ? [
              "--code-publisher",
              to?.publisher ?? "",
              ...code.flatMap(({ digest }) => ["--code", digest]),
            ]
          : []),
      );
      if (applied.out === "") throw new Error(applied.err);
      return { code: applied.code, decision: JSON.parse(applied.out) };
    },
    save,
    async offer(bundle) {
      const { code, err } = await service.instance("import", await save(bundle));
      if (code !== 0) throw new Error(err);
    },
    async lapse(role) {
      // Backdating the lease would put the database behind the mark on the process's
      // volume. That simulates a restore, not a crash.
      await db.sql`
        SELECT pg_sleep(GREATEST(0, extract(epoch FROM expires_at - clock_timestamp())
                                   + ${LEASE_TIMING.takeoverMs / 1000}::float8))
          FROM conditions.ingest_role_lease WHERE role = ${role} AND released_at IS NULL`;
    },
    async close() {
      for (const { child, exited } of processes) {
        child.kill("SIGKILL");
        await exited;
      }
      if (!succeeds) await provider.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
  return service;
}

/** A release like `base` but for some files and some readers, as the next one of its publisher. */
export function derived(
  base: Release,
  sequence: number,
  changes: {
    files?: Readonly<Record<string, (text: string) => string>>;
    readers?: Readonly<Record<string, (code: string) => string>>;
  },
): Promise<Release> {
  return (async () => {
    const parts = new Map<string, Buffer>();
    const edit = async <T extends { digest: string; bytes: number }>(
      entry: T,
      path: string,
      change: ((text: string) => string) | undefined,
    ): Promise<T> => {
      if (change === undefined) return entry;
      const before = (await base.read(path)).toString("utf8");
      const after = change(before);
      if (after === before) throw new Error(`${path} is what it was`);
      const bytes = Buffer.from(after);
      parts.set(path, bytes);
      return { ...entry, digest: sha256(bytes), bytes: bytes.length };
    };
    const manifest = {
      ...base.manifest,
      sequence,
      provenance: { ...base.manifest.provenance, commit: "1".repeat(40) },
      artifacts: await Promise.all(
        base.manifest.artifacts.map((artifact) =>
          edit(artifact, `importers/${artifact.file}`, changes.readers?.[artifact.family]),
        ),
      ),
      files: await Promise.all(
        base.manifest.files.map((file) => edit(file, file.path, changes.files?.[file.path])),
      ),
    };
    const bytes = Buffer.from(JSON.stringify(manifest));
    return {
      digest: sha256(bytes),
      manifest,
      bytes,
      read: async (path) => parts.get(path) ?? base.read(path),
      locate: async () => {
        throw new Error("a release is run once it is stored");
      },
    };
  })();
}
