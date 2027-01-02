import { createHash } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fetchEndpoint as baseFetchEndpoint, createFetchState } from "../fetch.js";
import type { FetchOptions } from "../fetch-types.js";
import { memoryAccounts, type ProviderAccounts } from "../provider-account.js";
import {
  punHostFetch as baseHostFetch,
  onPunHost,
  PUN_BUDGET,
  PUN_ROOT,
  punElapsedMs,
} from "../pun.js";
import { catalogFeed } from "./helpers/catalog-feed.js";
import { generationSlot, readIndex } from "./helpers/generation.js";

vi.mock("../pun-coordination.js", () => ({
  punCoordinationDirectory: () => "test-memory-coordination",
  withPunCoordination: async (
    _directory: string,
    work: (budget: {
      next: number;
      reserveUntil: (n: number) => Promise<void>;
    }) => Promise<unknown>,
  ) => work({ next: 0, reserveUntil: async () => {} }),
}));
const fetchEndpoint: typeof baseFetchEndpoint = (feed, role, fetcher, opts) =>
  baseFetchEndpoint(feed, role, fetcher, { slot: generationSlot, readIndex, ...opts });
const punHostFetch = (fetcher: typeof fetch, accounts: ProviderAccounts = memoryAccounts()) =>
  baseHostFetch(fetcher, accounts);
const shard = Buffer.from(
  JSON.stringify({
    _generated_at: "2026-11-06T07:04:56Z",
    _snapshot_date: "2026-11-06",
    punti: [],
  }),
);
const entry = {
  key: "pun/092090.json",
  size: shard.length,
  md5: createHash("md5").update(shard).digest("hex"),
};
const manifest = (files = [entry]) =>
  JSON.stringify({ sources: { pun: { status: "ok", last_run: "2026-11-06T07:08:53Z", files } } });
const feed = catalogFeed({
  id: "it-agid-pun-charging",
  format: "pun",
  endpoints: {
    main: { url: "https://cruscotto-italia.dati.gov.it/data/manifest.json", cadenceSec: 86400 },
  },
});
async function run(fn: typeof fetch) {
  return fetchEndpoint(feed, "main", fn, { state: createFetchState() });
}
let clockAt = Date.now();
async function clock<T>(work: () => Promise<T>) {
  vi.useFakeTimers();
  vi.setSystemTime(clockAt);
  try {
    const p = work();
    const observed = p.catch(() => {});
    await vi.runAllTimersAsync();
    await observed;
    return await p;
  } finally {
    clockAt = Date.now();
    vi.useRealTimers();
  }
}
describe("PUN acquisition", () => {
  it("paces and verifies a full 5,618-file listing between its two manifests", async () => {
    // Match the catalogue's shard count with synthetic municipal keys and small valid file bodies.
    const files = Array.from({ length: 5618 }, (_, i) => ({
      ...entry,
      key: `pun/${String(i + 1).padStart(6, "0")}.json`,
    }));
    const index = manifest(files);
    const calls: number[] = [];
    const result = await clock(() =>
      run(async (input) => {
        calls.push(Date.now());
        return new Response(String(input).endsWith("manifest.json") ? index : shard);
      }),
    );
    expect(result.status).toBe("fetched");
    if (result.status !== "fetched") throw Error(result.status);
    expect(result.partitions).toEqual({ succeeded: 5618, failed: 0, total: 5618 });
    expect(result.buffers).toHaveLength(5620);
    expect(calls).toHaveLength(5620);
    expect(calls.every((time, i) => i === 0 || time - calls[i - 1]! >= 1000)).toBe(true);
    expect(calls.at(-1)! - calls[0]!).toBeLessThan(PUN_BUDGET.elapsedMs);
    result.accept();
  }, 30000);
  it("freezes and rechecks the digest-checked bundle with default settings and no assertion flags", async () => {
    const urls: string[] = [];
    const result = await clock(() =>
      run(async (input) => {
        urls.push(String(input));
        return new Response(String(input).endsWith("manifest.json") ? manifest() : shard);
      }),
    );
    expect(urls.map((u) => new URL(u).pathname)).toEqual([
      "/data/manifest.json",
      "/data/pun/092090.json",
      "/data/manifest.json",
    ]);
    expect(result.status).toBe("fetched");
    if (result.status !== "fetched") throw Error(result.status);
    expect(result.buffers).toEqual([Buffer.from(manifest()), shard, Buffer.from(manifest())]);
    expect(result.payloads.map((p) => p.url)).toEqual(urls);
    expect(result.responses ?? result.buffers).toEqual(result.buffers);
  });
  it.each([
    ["size", Buffer.from("bad")],
    ["digest", Buffer.alloc(shard.length)],
  ] as const)("rejects a shard with a mismatched %s", async (_, bad) => {
    await expect(
      clock(() =>
        run(
          async (input) => new Response(String(input).endsWith("manifest.json") ? manifest() : bad),
        ),
      ),
    ).rejects.toThrow(
      "generation: size/digest mismatch: https://cruscotto-italia.dati.gov.it/data/pun/092090.json",
    );
  });
  it.each(["missing", "generation", "empty", "path"])(
    "refuses %s without accepting a partial bundle",
    async (mode) => {
      let manifests = 0;
      await expect(
        clock(() =>
          run(async (input) => {
            if (String(input).endsWith("manifest.json")) {
              manifests++;
              return new Response(
                mode === "empty"
                  ? manifest([])
                  : mode === "path"
                    ? manifest([{ ...entry, key: "pun/../secret.json" }])
                    : mode === "generation" && manifests === 2
                      ? manifest([{ ...entry, md5: "0".repeat(32) }])
                      : manifest(),
              );
            }
            return mode === "missing"
              ? new Response("missing", { status: 404 })
              : new Response(shard);
          }),
        ),
      ).rejects.toThrow();
    },
  );
  it("backs off 429 and coordinates different feed identities on the host", async () => {
    const starts: number[] = [];
    let calls = 0;
    await clock(async () => {
      const fn: typeof fetch = async (input) => {
        starts.push(Date.now());
        calls++;
        return calls === 1
          ? new Response(null, { status: 429, headers: { "Retry-After": "5" } })
          : new Response(String(input).endsWith("manifest.json") ? manifest() : shard);
      };
      await Promise.all([
        run(fn),
        fetchEndpoint({ ...feed, id: "other-pun" }, "main", fn, { state: createFetchState() }),
      ]);
    });
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(5000);
    for (let i = 1; i < starts.length; i++)
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1000);
  });
  it("revalidates a 304 cached body against the current manifest", async () => {
    const state = createFetchState();
    const validators: (string | null)[] = [];
    let corrupt = false;
    const fn: typeof fetch = async (input, init) => {
      if (String(input).endsWith("manifest.json")) {
        return new Response(manifest([{ ...entry, ...(corrupt ? { md5: "0".repeat(32) } : {}) }]));
      }
      validators.push(new Headers(init?.headers).get("If-None-Match"));
      return validators.length > 1
        ? new Response(null, { status: 304 })
        : new Response(shard, { headers: { etag: '"v1"' } });
    };
    await clock(async () => {
      const first = await fetchEndpoint(feed, "main", fn, { state });
      if (first.status !== "fetched") throw Error();
      first.accept();
      expect((await fetchEndpoint(feed, "main", fn, { state })).status).toBe("fetched");
      expect(validators).toEqual([null]);
      corrupt = true;
      await expect(fetchEndpoint(feed, "main", fn, { state })).rejects.toThrow(
        "generation: size/digest mismatch: https://cruscotto-italia.dati.gov.it/data/pun/092090.json",
      );
      expect(validators).toEqual([null, '"v1"']);
    });
  });
});
it.each([429, 503])(
  "promptly defers HTTP %i and makes no further calls during the cooldown",
  async (status) => {
    await clock(async () => {
      const fn = vi.fn(
        async () => new Response(null, { status, headers: { "Retry-After": "90000" } }),
      );
      const start = Date.now();
      await expect(run(fn)).rejects.toThrow(/later poll/);
      expect(Date.now() - start).toBeLessThan(PUN_BUDGET.elapsedMs);
      expect(fn).toHaveBeenCalledTimes(1);
      await expect(run(fn)).rejects.toThrow(/later poll/);
      expect(fn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(90_000_001);
    });
  },
);

it("aborts an active body and releases the host queue", async () => {
  await clock(async () => {
    await vi.advanceTimersByTimeAsync(100000000);
    const controller = new AbortController();
    const cancel = vi.fn();
    const fn = vi.fn(async () => new Response(new ReadableStream({ cancel })));
    const fetch = punHostFetch(fn);
    const result = fetch(feed.endpoints.main!.url!, { signal: controller.signal });
    const rejection = expect(result).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    await rejection;
    expect(cancel).toHaveBeenCalled();
    const next = punHostFetch(async () => new Response("ok"));
    expect((await next(feed.endpoints.main!.url!)).status).toBe(200);
  });
});

it("bounds a stalled response body by total elapsed acquisition time", async () => {
  await clock(async () => {
    const cancel = vi.fn();
    const fn = vi.fn(async () => new Response(new ReadableStream({ cancel })));
    const start = Date.now();
    await expect(run(fn)).rejects.toThrow(/time budget exceeded/);
    expect(Date.now() - start).toBeLessThanOrEqual(PUN_BUDGET.elapsedMs);
    expect(cancel).toHaveBeenCalled();
  });
});
it("takes the elapsed limit from the environment", async () => {
  await clock(async () => {
    const fn = vi.fn(async () => new Response(new ReadableStream()));
    const start = Date.now();
    vi.stubEnv("OPENCONDITIONS_PUN_TIMEOUT_MS", "21600000");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    await expect(fetchEndpoint(feed, "main", fn, { state: createFetchState() })).rejects.toThrow(
      /time budget exceeded/,
    );
    expect(Date.now() - start).toBe(21_600_000);
  });
});
it.each([
  [undefined, PUN_BUDGET.elapsedMs],
  ["", PUN_BUDGET.elapsedMs],
  ["0", PUN_BUDGET.elapsedMs],
  ["-1", PUN_BUDGET.elapsedMs],
  ["six hours", PUN_BUDGET.elapsedMs],
  ["21600000", 21_600_000],
  ["999999999999", 86_400_000],
])("reads OPENCONDITIONS_PUN_TIMEOUT_MS=%s as %i ms", (value, expected) => {
  expect(punElapsedMs({ OPENCONDITIONS_PUN_TIMEOUT_MS: value })).toBe(expected);
});
describe("a pass after one that hit the deadline", () => {
  const files = [1, 2, 3].map((i) => ({ ...entry, key: `pun/00000${i}.json` }));
  const path = (input: RequestInfo | URL) => String(input).slice(PUN_ROOT.length);
  /** One pass that verifies two shards, then stalls on the third until its deadline. */
  async function interrupted(onHeldOver?: FetchOptions["onHeldOver"]) {
    const state = createFetchState();
    await expect(
      fetchEndpoint(
        feed,
        "main",
        async (input) => {
          if (path(input) === "manifest.json") return new Response(manifest(files));
          return path(input) === files[2]!.key
            ? new Response(new ReadableStream())
            : new Response(shard, { headers: { etag: '"v1"' } });
        },
        { state, onHeldOver },
      ),
    ).rejects.toThrow(/time budget exceeded/);
    expect(state.conditional.size).toBe(0);
    return state;
  }

  it("requests only the shards still missing and reports only what it received", async () => {
    await clock(async () => {
      const heldOver: string[] = [];
      const state = await interrupted(async (responses) => {
        for (const { payload, body } of responses) {
          expect(body).toEqual(shard);
          heldOver.push(payload.url.slice(PUN_ROOT.length));
        }
      });
      expect(heldOver).toEqual([files[0]!.key, files[1]!.key]);
      const asked: string[] = [];
      const onHeldOver = vi.fn(async () => {});
      const result = await fetchEndpoint(
        feed,
        "main",
        async (input) => {
          asked.push(path(input));
          return new Response(path(input) === "manifest.json" ? manifest(files) : shard);
        },
        { state, onHeldOver },
      );
      expect(onHeldOver).not.toHaveBeenCalled();
      expect(asked).toEqual(["manifest.json", files[2]!.key, "manifest.json"]);
      if (result.status !== "fetched") throw Error(result.status);
      expect(result.buffers).toHaveLength(5);
      expect(result.payloads.map((p) => p.url.slice(PUN_ROOT.length))).toEqual(asked);
      expect(result.responses).toEqual([
        Buffer.from(manifest(files)),
        shard,
        Buffer.from(manifest(files)),
      ]);
      expect(state.conditional.size).toBe(0);
      result.accept();
      expect(state.conditional.size).toBe(3);
      expect(state.conditional.get(`generation\0${PUN_ROOT}${files[0]!.key}`)?.etag).toBe('"v1"');
      expect(state.verifiedFiles?.size).toBe(0);
    });
  });

  it("keeps nothing a cancelled pass received, since it is not archived", async () => {
    await clock(async () => {
      const state = createFetchState();
      const controller = new AbortController();
      const onHeldOver = vi.fn(async () => {});
      await expect(
        fetchEndpoint(
          feed,
          "main",
          async (input) => {
            if (path(input) === "manifest.json") return new Response(manifest(files));
            if (path(input) === files[2]!.key) controller.abort(Error("shutdown"));
            return new Response(shard);
          },
          { state, onHeldOver, signal: controller.signal },
        ),
      ).rejects.toThrow(/shutdown/);
      expect(onHeldOver).not.toHaveBeenCalled();
      expect(state.verifiedFiles?.size).toBe(0);
    });
  });

  it("requests every shard of a new generation", async () => {
    await clock(async () => {
      const state = await interrupted();
      const renewed = Buffer.from(shard.toString().replaceAll("2026-11-06", "2026-11-07"));
      const next = files.map((f) => ({
        ...f,
        size: renewed.length,
        md5: createHash("md5").update(renewed).digest("hex"),
      }));
      const asked: string[] = [];
      const result = await fetchEndpoint(
        feed,
        "main",
        async (input) => {
          asked.push(path(input));
          return new Response(path(input) === "manifest.json" ? manifest(next) : renewed);
        },
        { state },
      );
      expect(asked).toEqual(["manifest.json", ...next.map((f) => f.key), "manifest.json"]);
      if (result.status !== "fetched") throw Error(result.status);
    });
  });

  it("keeps no more than the listed generation over repeated failures", async () => {
    await clock(async () => {
      const state = createFetchState();
      const kept = () => [...(state.verifiedFiles ?? [])];
      for (let day = 1; day <= 5; day++) {
        const body = Buffer.from(shard.toString().replaceAll("2026-11-06", `2026-11-0${day}`));
        const md5 = createHash("md5").update(body).digest("hex");
        // Each generation lists other municipalities, so their URLs would add up.
        const listed = [1, 2, 3].map((i) => ({
          key: `pun/0000${day}${i}.json`,
          size: body.length,
          md5,
        }));
        for (let attempt = 0; attempt < 2; attempt++) {
          let calls = 0;
          await expect(
            fetchEndpoint(
              feed,
              "main",
              async (input) => {
                calls++;
                if (path(input) === "manifest.json") return new Response(manifest(listed));
                return path(input) === listed[2]!.key
                  ? new Response(null, { status: 404 })
                  : new Response(body);
              },
              { state },
            ),
          ).rejects.toThrow(/HTTP 404/);
          expect(calls).toBe(attempt === 0 ? 4 : 2);
          expect(kept().map(([url]) => url)).toEqual(
            listed.slice(0, 2).map((f) => PUN_ROOT + f.key),
          );
          expect(kept().reduce((sum, [, k]) => sum + k.held.body.data.length, 0)).toBe(
            2 * body.length,
          );
        }
      }
      expect(state.conditional.size).toBe(0);
    });
  });

  it("requests a shard kept under another digest after the pass started", async () => {
    await clock(async () => {
      const state = createFetchState();
      const stale = Buffer.alloc(shard.length);
      const result = await fetchEndpoint(
        feed,
        "main",
        async (input) => {
          if (path(input) === "manifest.json") return new Response(manifest(files));
          // An overlapping pass of an earlier generation adds its shard late.
          if (path(input) === files[0]!.key)
            state.verifiedFiles!.set(PUN_ROOT + files[1]!.key, {
              md5: "0".repeat(32),
              held: { body: { data: stale, bytes: stale.length, gzipped: false } },
            });
          return new Response(shard);
        },
        { state },
      );
      if (result.status !== "fetched") throw Error(result.status);
      expect(result.buffers[2]).toEqual(shard);
    });
  });
});
it("cancels queued work without a provider call and releases the queue after active cancellation", async () => {
  await clock(async () => {
    const active = new AbortController();
    const queued = new AbortController();
    const fn = vi.fn(async () => new Response(new ReadableStream()));
    const host = punHostFetch(fn);
    const first = host(feed.endpoints.main!.url!, { signal: active.signal });
    const firstRejected = expect(first).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    const second = host(feed.endpoints.main!.url!, { signal: queued.signal });
    const secondRejected = expect(second).rejects.toThrow();
    queued.abort();
    await secondRejected;
    expect(fn).toHaveBeenCalledTimes(1);
    active.abort();
    await firstRejected;
  });
});
it("cancels an oversized shard stream and never accepts partial cache", async () => {
  await clock(async () => {
    const state = createFetchState();
    const cancel = vi.fn();
    const fn = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("manifest.json")
        ? new Response(manifest())
        : new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
              },
              cancel,
            }),
          ),
    );
    await expect(fetchEndpoint(feed, "main", fn, { state })).rejects.toThrow(/larger than/);
    expect(cancel).toHaveBeenCalled();
    expect(state.conditional.size).toBe(0);
  });
});

it("defers long Retry-After immediately from headers even when its body stalls", async () => {
  await clock(async () => {
    const cancel = vi.fn();
    const start = Date.now();
    const fn = vi.fn(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          status: 429,
          headers: { "Retry-After": "90000" },
        }),
    );
    await expect(run(fn)).rejects.toThrow(/later poll/);
    expect(Date.now() - start).toBeLessThan(10000);
    expect(cancel).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(90000000);
  });
});

it("cancels a pacing wait without shortening the next permitted request time", async () => {
  await clock(async () => {
    const starts: number[] = [];
    const fetch = punHostFetch(async () => {
      starts.push(Date.now());
      return new Response("ok");
    });
    await fetch(feed.endpoints.main!.url!);
    const controller = new AbortController();
    const pending = fetch(feed.endpoints.main!.url!, { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow();
    setTimeout(() => controller.abort(), 100);
    await rejected;
    expect(starts).toHaveLength(1);
    await fetch(feed.endpoints.main!.url!);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1000);
  });
});
it("reuses a digest-matching accepted shard without spending another municipal request", async () => {
  const state = createFetchState();
  let shards = 0;
  const fn: typeof fetch = async (input) => {
    if (String(input).endsWith("manifest.json")) return new Response(manifest());
    shards++;
    return new Response(shard, { headers: { etag: '"stable"' } });
  };
  await clock(async () => {
    const first = await fetchEndpoint(feed, "main", fn, { state });
    if (first.status !== "fetched") throw Error();
    first.accept();
    const next = await fetchEndpoint(feed, "main", fn, { state });
    expect(next.status).toBe("fetched");
    expect(shards).toBe(1);
    if (next.status !== "fetched") throw Error(next.status);
    expect(next.validatedAtNetwork).toBe(true);
    expect(next.buffers).toEqual([Buffer.from(manifest()), shard, Buffer.from(manifest())]);
    const index = "https://cruscotto-italia.dati.gov.it/data/manifest.json";
    expect(next.urls).toEqual([
      index,
      "https://cruscotto-italia.dati.gov.it/data/pun/092090.json",
      index,
    ]);
    expect(next.payloads.map((p) => p.url)).toEqual([index, index]);
    expect(next.responses).toEqual([Buffer.from(manifest()), Buffer.from(manifest())]);
  });
});
it("none bypasses the shared PUN shard cache and leaves retained entries untouched", async () => {
  const state = createFetchState();
  const key = `generation\0${PUN_ROOT}${entry.key}`;
  state.conditional.set(key, {
    etag: '"saved"',
    body: { data: shard, bytes: shard.length, gzipped: false },
  });
  const before = new Map(state.conditional);
  const validators: (string | null)[] = [];
  await clock(async () => {
    const result = await fetchEndpoint(
      { ...feed, rawRetention: "none" },
      "main",
      async (input, init) => {
        if (String(input).endsWith("manifest.json")) return new Response(manifest());
        validators.push(new Headers(init?.headers).get("If-None-Match"));
        return new Response(shard, { headers: { etag: '"new"' } });
      },
      { state },
    );
    if (result.status !== "fetched") throw Error(result.status);
    expect(result.buffers).toHaveLength(3);
    result.accept();
  });
  expect(validators).toEqual([null]);
  expect(state.conditional).toEqual(before);
});
it("prunes obsolete PUN validators without rescanning the generation for each reused shard", async () => {
  const state = createFetchState();
  const files = Array.from({ length: 64 }, (_, i) => ({
    ...entry,
    key: `pun/${100000 + i}.json`,
  }));
  for (const file of files) {
    state.conditional.set(`generation\0${PUN_ROOT}${file.key}`, {
      body: { data: shard, bytes: shard.length, gzipped: false },
      etag: file.key,
    });
  }
  state.conditional.set("other#main\0url", { etag: "unrelated" });
  const retained = new Map(state.conditional);
  const obsolete = `generation\0${PUN_ROOT}${entry.key}`;
  state.conditional.set(obsolete, { etag: "obsolete" });
  const result = await clock(() =>
    fetchEndpoint(feed, "main", async () => new Response(manifest(files)), { state }),
  );
  if (result.status !== "fetched") throw Error("expected a complete generation");
  expect(state.conditional.has(obsolete)).toBe(true);

  // Count URL reads during acceptance so the regression test needs no timing threshold.
  let reads = 0;
  for (const [i, url] of result.urls.entries()) {
    Object.defineProperty(result.urls, i, {
      get() {
        reads++;
        return url;
      },
    });
  }
  result.accept();
  expect(state.conditional).toEqual(retained);
  expect(reads).toBeLessThanOrEqual(2 * result.urls.length);
});
it.each(["accept", "generation change", "abort"])(
  "stages a replacement validator until publication (%s)",
  async (mode) => {
    const state = createFetchState();
    const key = `generation\0${PUN_ROOT}${entry.key}`;
    state.conditional.set(key, {
      etag: '"old"',
      body: { data: Buffer.alloc(shard.length), bytes: shard.length, gzipped: false },
    });
    const obsolete = `generation\0${PUN_ROOT}pun/111111.json`;
    state.conditional.set(obsolete, { etag: "obsolete" });
    const before = new Map(state.conditional);
    const controller = new AbortController();
    let manifests = 0;
    const fn: typeof fetch = async (input, init) => {
      if (String(input).endsWith("manifest.json")) {
        if (++manifests === 2) {
          if (mode === "abort") controller.abort(Error("poll interrupted"));
          if (mode === "generation change")
            return new Response(manifest([{ ...entry, key: "pun/123456.json" }]));
        }
        return new Response(manifest());
      }
      expect(new Headers(init?.headers).get("If-None-Match")).toBe('"old"');
      return new Response(shard, { headers: { etag: '"new"' } });
    };
    const request = clock(() =>
      fetchEndpoint(feed, "main", fn, { state, signal: controller.signal }),
    );
    if (mode !== "accept") {
      await expect(request).rejects.toThrow(
        mode === "abort" ? /poll interrupted/ : /changed during acquisition/,
      );
      expect(state.conditional).toEqual(before);
      return;
    }
    const result = await request;
    if (result.status !== "fetched") throw Error("expected a complete generation");
    expect(state.conditional).toEqual(before);
    result.accept();
    expect(state.conditional.get(key)).toMatchObject({ etag: '"new"', body: { data: shard } });
    expect(state.conditional.has(obsolete)).toBe(false);
  },
);
it("rejects repeated manifest paths before starting any municipal requests", async () => {
  const fn = vi.fn(async () => new Response(manifest([entry, entry])));
  await expect(clock(() => run(fn))).rejects.toThrow(/listed twice/);
  expect(fn).toHaveBeenCalledTimes(1);
});
it("also defers out-of-budget cooldown for other mirror callers using the shared host budget", async () => {
  await clock(async () => {
    const fn = vi.fn(
      async () => new Response(null, { status: 429, headers: { "Retry-After": "90000" } }),
    );
    const started = Date.now();
    await expect(
      punHostFetch(fn)("https://cruscotto-italia.dati.gov.it/data/other/092090.json"),
    ).rejects.toThrow(/later poll/);
    expect(Date.now() - started).toBeLessThan(PUN_BUDGET.elapsedMs);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(90000000);
  });
});

describe("the mirror's account", () => {
  const index = feed.endpoints["main"]!.url!;
  const settled = (accounts: ProviderAccounts) => accounts("cruscotto-italia.dati.gov.it").read();

  it("charges a request before it is sent and gives back what the answer did not take", async () => {
    await clock(async () => {
      const accounts = memoryAccounts();
      let inFlight: Awaited<ReturnType<typeof settled>> | undefined;
      await punHostFetch(async () => {
        inFlight = await settled(accounts);
        return new Response("ok");
      }, accounts)(index);
      expect(inFlight).toMatchObject({ requests: 1, bytes: 16 * 1024 * 1024 });
      expect(await settled(accounts)).toMatchObject({ requests: 1, bytes: 2 });
    });
  });

  it("keeps the whole charge of a request that never came to an end", async () => {
    await clock(async () => {
      const accounts = memoryAccounts();
      const lost = punHostFetch(async () => Promise.reject(Error("killed")), accounts)(index);
      await expect(lost).rejects.toThrow(/killed/);
      expect(await settled(accounts)).toMatchObject({ requests: 1, bytes: 16 * 1024 * 1024 });
    });
  });

  it("starts no new budget with a new pass, but does with a new day", async () => {
    await clock(async () => {
      const accounts = memoryAccounts();
      const account = accounts("cruscotto-italia.dati.gov.it");
      const spent = { ...PUN_BUDGET, bytes: Number.MAX_SAFE_INTEGER };
      for (let i = 0; i < PUN_BUDGET.requests; i++) await account.charge(spent, 0);
      const fn = vi.fn(async () => new Response("ok"));
      await expect(punHostFetch(fn, accounts)(index)).rejects.toThrow(/request budget exceeded/);
      expect(fn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(PUN_BUDGET.windowMs);
      expect((await punHostFetch(fn, accounts)(index)).status).toBe(200);
    });
  });

  it("holds a new process to the pause an earlier one was told", async () => {
    await clock(async () => {
      const accounts = memoryAccounts();
      await accounts("cruscotto-italia.dati.gov.it").pause(Date.now() + 90_000_000, 1);
      const fn = vi.fn(async () => new Response("ok"));
      await expect(punHostFetch(fn, accounts)(index)).rejects.toThrow(/later poll/);
      expect(fn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(90_000_001);
    });
  });
});

it("knows the mirror by its host, however an address writes it", () => {
  for (const url of [
    PUN_ROOT,
    "https://Cruscotto-Italia.dati.gov.it/data/",
    "https://cruscotto-italia.dati.gov.it:443/data/",
    "https://cruscotto-italia.dati.gov.it?x=1",
  ]) {
    expect(onPunHost(url), url).toBe(true);
  }
  for (const url of ["https://cruscotto-italia.dati.gov.it.example/", "${@a.b}/x", undefined]) {
    expect(onPunHost(url), url).toBe(false);
  }
});
