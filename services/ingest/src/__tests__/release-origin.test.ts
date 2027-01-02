import type { LookupFn } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { encodeBundle, MAX_BUNDLE_BYTES } from "../releases/bundle.js";
import { downloadBundle, RELEASE_ORIGIN, releaseOrigin } from "../releases/origin.js";
import { memoryRelease, servedBy, TestPublisher } from "./helpers/releases.js";

const lookup: LookupFn = async () => [{ address: "93.184.215.14", family: 4 }];
const env = { [RELEASE_ORIGIN]: "https://mirror.example/importers.bundle" };

/** Answers each address once as told, and notes what was asked. */
function server(answers: Record<string, () => Response>) {
  const asked: string[] = [];
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    return answers[url]?.() ?? new Response("no such file", { status: 404 });
  }) as typeof globalThis.fetch;
  return { asked, fetch, lookup };
}

describe("the online check", () => {
  const url = env[RELEASE_ORIGIN] as string;
  const bundle = async () => {
    const release = memoryRelease(1, {
      readers: [
        { family: "charging/irve", code: Buffer.from("code"), slots: servedBy("charging/irve") },
      ],
    });
    return encodeBundle(await new TestPublisher().publish(release));
  };
  const body = (bytes: Buffer) => new Uint8Array(bytes);

  it("downloads the one file of its origin", async () => {
    const bytes = await bundle();
    const origin = server({ [url]: () => new Response(body(bytes)) });
    const read = await downloadBundle(env, origin);
    expect([...read.targets.keys()].sort()).toEqual(["releases/1.json", "withdrawals.json"]);
    expect(origin.asked).toEqual([url]);
  });

  it("follows no redirect away from the origin", async () => {
    const elsewhere = "https://elsewhere.example/importers.bundle";
    const origin = server({
      [url]: () => new Response(null, { status: 302, headers: { location: elsewhere } }),
      [elsewhere]: () => new Response("never asked"),
    });
    await expect(downloadBundle(env, origin)).rejects.toThrow();
    expect(origin.asked).toEqual([url]);
  });

  it("refuses what is cut short, too large or not there", async () => {
    const bytes = await bundle();
    const cut = server({ [url]: () => new Response(body(bytes.subarray(0, bytes.length - 20))) });
    await expect(downloadBundle(env, cut)).rejects.toThrow("no importer bundle");
    const large = server({
      [url]: () =>
        new Response(body(bytes), { headers: { "content-length": `${MAX_BUNDLE_BYTES + 1}` } }),
    });
    await expect(downloadBundle(env, large)).rejects.toThrow();
    await expect(downloadBundle(env, server({}))).rejects.toThrow("HTTP 404");
  });

  it("asks the project's own address, and follows it wherever the project keeps the file", async () => {
    const { url: own } = releaseOrigin({});
    expect(own).toBe("https://openconditions.org/importers/openconditions-importers.bundle");
    const bytes = await bundle();
    const leadingTo = (location: string) =>
      server({
        [own]: () => new Response(null, { status: 307, headers: { location } }),
        [location]: () => new Response(body(bytes)),
      });
    for (const kept of [
      "https://raw.githubusercontent.com/OpenConditions/openconditions/importers/openconditions-importers.bundle",
      "https://downloads.openconditions.org/openconditions-importers.bundle",
      "https://openconditions.org/files/openconditions-importers.bundle",
    ]) {
      const origin = leadingTo(kept);
      expect((await downloadBundle({}, origin)).targets.size).toBe(2);
      expect(origin.asked).toEqual([own, kept]);
    }
    for (const strange of [
      "https://elsewhere.example/b",
      "https://notopenconditions.org/b",
      "https://openconditions.org.example/b",
    ]) {
      const origin = leadingTo(strange);
      await expect(downloadBundle({}, origin), strange).rejects.toThrow("not its origin");
      expect(origin.asked).toEqual([own]);
    }
    const plain = leadingTo("http://raw.githubusercontent.com/OpenConditions/b");
    await expect(downloadBundle({}, plain)).rejects.toThrow("unencrypted");
    expect(plain.asked).toEqual([own]);
  });

  it("has a fixed address, which only the deployment can replace by another", () => {
    for (const bad of [
      "http://mirror.example/x",
      "https://user:pass@mirror.example/x",
      "file:///etc/passwd",
      "mirror.example",
    ]) {
      expect(() => releaseOrigin({ [RELEASE_ORIGIN]: bad })).toThrow(RELEASE_ORIGIN);
    }
  });
});

it("cancels a stalled download before the origin deadline", async () => {
  const stop = new AbortController();
  let response!: () => void;
  const responsePromise = new Promise<void>((resolve) => {
    response = resolve;
  });
  const transport = async (_input: unknown, init?: RequestInit) => {
    response();
    await new Promise<void>((resolve) => {
      init?.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    throw new Error("cancelled");
  };
  const download = downloadBundle(env, {
    lookup,
    fetch: transport as typeof fetch,
    signal: stop.signal,
  });
  await responsePromise;
  stop.abort(new Error("caller gone"));
  await expect(download).rejects.toThrow("caller gone");
}, 2000);
