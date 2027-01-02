import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { downloadLargeArtifact } from "../download.js";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

function fakeFetch(map: Record<string, { status?: number; body?: string }>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const entry = map[String(input)];
    if (!entry) return new Response(null, { status: 404 });
    return new Response(entry.body ?? null, { status: entry.status ?? 200 });
  }) as unknown as typeof fetch;
}

describe("downloadLargeArtifact", () => {
  it("cleans up scratch when the job loses authority during sidecar verification", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "oc-scratch-test-"));
    const job = new AbortController();
    try {
      await expect(
        downloadLargeArtifact("http://x/a.pbf", {
          tmpDir,
          signal: job.signal,
          fetchImpl: async (url, init) => {
            if (!String(url).endsWith(".md5")) return new Response("abc");
            job.abort(new Error("job retired"));
            init?.signal?.throwIfAborted();
            return new Response(null, { status: 404 });
          },
        }),
      ).rejects.toThrow("job retired");
      expect(await readdir(tmpDir)).toEqual([]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
  it("stops a growing artifact before a denied scratch write and removes its directory", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "oc-scratch-test-"));
    try {
      await expect(
        downloadLargeArtifact("http://x/a.pbf", {
          tmpDir,
          fetchImpl: fakeFetch({ "http://x/a.pbf": { body: "abcd" } }),
          beforeWrite: async (bytes) => {
            if (bytes > 3) throw new Error("scratch full");
          },
        }),
      ).rejects.toThrow("scratch full");
      expect(await readdir(tmpDir)).toEqual([]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
  const failures = [
    { status: 404, cancel: () => new Promise<void>(() => {}) },
    { status: 503, cancel: () => Promise.reject(new Error("connection dropped")) },
  ];

  it("streams the body to a temp file and returns bytes + md5", async () => {
    const data = "PBF-BYTES-123";
    const f = fakeFetch({
      "http://x/a.pbf": { body: data },
      "http://x/a.pbf.md5": { body: `${md5(data)}  a.pbf` },
    });
    const r = await downloadLargeArtifact("http://x/a.pbf", { fetchImpl: f });
    try {
      expect(r.bytes).toBe(Buffer.byteLength(data));
      expect(r.md5).toBe(md5(data));
      expect(readFileSync(r.path, "utf8")).toBe(data);
    } finally {
      await rm(r.dir, { recursive: true, force: true });
    }
  });

  it("throws (and cleans up) when the md5 sidecar disagrees — truncation defense", async () => {
    const f = fakeFetch({
      "http://x/a.pbf": { body: "DATA" },
      "http://x/a.pbf.md5": { body: `${md5("OTHER")}  a.pbf` },
    });
    const tmpDir = await mkdtemp(join(tmpdir(), "oc-md5-test-"));
    try {
      await expect(
        downloadLargeArtifact("http://x/a.pbf", { fetchImpl: f, tmpDir }),
      ).rejects.toThrow(/md5 mismatch/);
      expect(await readdir(tmpDir)).toEqual([]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips verification when the sidecar is absent (404)", async () => {
    const data = "NOMD5";
    const f = fakeFetch({ "http://x/a.pbf": { body: data } });
    const r = await downloadLargeArtifact("http://x/a.pbf", { fetchImpl: f });
    try {
      expect(r.md5).toBe(md5(data));
    } finally {
      await rm(r.dir, { recursive: true, force: true });
    }
  });

  it.each(failures)(
    "cancels a $status sidecar without delaying the download",
    async ({ status, cancel }) => {
      const onCancel = vi.fn(cancel);
      const sidecar = new Response(new ReadableStream({ cancel: onCancel }), { status });
      const r = await downloadLargeArtifact("http://x/a.pbf", {
        fetchImpl: async (url) => (String(url).endsWith(".md5") ? sidecar : new Response("DATA")),
      });
      try {
        expect(onCancel).toHaveBeenCalledOnce();
        expect(r.md5).toBe(md5("DATA"));
        expect(readFileSync(r.path, "utf8")).toBe("DATA");
      } finally {
        await rm(r.dir, { recursive: true, force: true });
      }
    },
  );

  it("names the temp file from the URL basename so osmium can infer the format", async () => {
    const f = fakeFetch({ "http://x/europe/netherlands-latest.osm.pbf": { body: "PBF" } });
    const r = await downloadLargeArtifact("http://x/europe/netherlands-latest.osm.pbf", {
      fetchImpl: f,
    });
    try {
      expect(r.path.endsWith("/netherlands-latest.osm.pbf")).toBe(true);
    } finally {
      await rm(r.dir, { recursive: true, force: true });
    }
  });

  it.each(failures)(
    "cancels a $status artifact and cleans up before reporting the HTTP error",
    async ({ status, cancel }) => {
      const onCancel = vi.fn(cancel);
      const response = new Response(new ReadableStream({ cancel: onCancel }), { status });
      const tmpDir = await mkdtemp(join(tmpdir(), "oc-download-test-"));
      try {
        await expect(
          downloadLargeArtifact("http://x/a.pbf?sig=private", {
            tmpDir,
            fetchImpl: async () => response,
          }),
        ).rejects.toThrow(`download failed for http://x/a.pbf?sig=***: HTTP ${status}`);
        expect(await readdir(tmpDir)).toEqual([]);
        expect(onCancel).toHaveBeenCalledOnce();
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it("gives a download its own deadline, not the shorter one of a feed fetch", async () => {
    // A country extract streams for minutes; feed fetches are cut at one.
    const server = createServer((req, res) => {
      if (req.url !== "/slow.pbf") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200);
      res.write("a");
      setTimeout(() => res.end("b"), 300);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const r = await downloadLargeArtifact(`http://127.0.0.1:${port}/slow.pbf`, {
        timeoutMs: 5_000,
        env: {
          OPENCONDITIONS_FETCH_TIMEOUT_MS: "100",
          OPENCONDITIONS_EGRESS_ALLOWED_HOSTS: "127.0.0.1",
        },
      });
      try {
        expect(readFileSync(r.path, "utf8")).toBe("ab");
      } finally {
        await rm(r.dir, { recursive: true, force: true });
      }
    } finally {
      server.close();
    }
  });
});
