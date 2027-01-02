import { constants } from "node:fs";
import { mkdtemp, open, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verifyFile } from "../importers/artifacts.js";
import { readPlainFile, sha256 } from "../releases/release.js";
import { ExecutionCache } from "../releases/store.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename) };
});

const code = Buffer.from("reader");
const artifact = { target: "node" as const, digest: sha256(code), bytes: code.length };
const name = `${artifact.digest}.mjs`;
let directory: string;
let path: string;
let cache: ExecutionCache;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "oc-cache-"));
  path = join(directory, name);
  cache = new ExecutionCache(directory);
});
afterEach(async () => {
  vi.clearAllMocks();
  await rm(directory, { force: true, recursive: true });
});

it("refuses a link and opens a bounded regular file at verification", async () => {
  const target = join(directory, "source.mjs");
  await writeFile(target, code);
  await symlink(target, path);
  await expect(verifyFile("reader", { ...artifact, path, file: name })).rejects.toThrow();
  expect(open).toHaveBeenCalledWith(path, expect.any(Number));
  expect(Number(vi.mocked(open).mock.calls[0]?.[1]) & constants.O_NOFOLLOW).toBe(
    constants.O_NOFOLLOW,
  );
});

it("reads at most one byte past the observed bound even if a file grows after stat", async () => {
  await writeFile(path, Buffer.alloc(1000));
  const handle = await open(path, "r");
  const stats = await handle.stat();
  vi.spyOn(handle, "stat").mockResolvedValueOnce(Object.assign(stats, { size: code.length }));
  const unbounded = vi.spyOn(handle, "readFile");
  const read = vi.spyOn(handle, "read");
  vi.mocked(open).mockResolvedValueOnce(handle);
  await expect(readPlainFile(path, code.length)).rejects.toThrow();
  expect(unbounded).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[0]).toHaveLength(code.length + 1);
});

it.each(["write", "close", "rename"])("removes its own partial on a failed %s", async (failure) => {
  const error = new Error(failure);
  if (failure === "rename") vi.mocked(rename).mockRejectedValueOnce(error);
  else {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open)
      .mockImplementationOnce(fs.open)
      .mockImplementationOnce(async (...args) => {
        const handle = await fs.open(...args);
        if (failure === "write") vi.spyOn(handle, "writeFile").mockRejectedValueOnce(error);
        else {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, "close").mockImplementationOnce(async () => {
            await close();
            throw error;
          });
        }
        return handle;
      });
  }
  await expect(cache.file(artifact, async () => code)).rejects.toThrow(failure);
  expect(await readdir(directory)).toEqual([]);
});

it("collects abandoned partial files even for retained content and leaves a concurrent writer alone", async () => {
  const abandoned = `${path}.9999999.interrupted`;
  await writeFile(abandoned, code);
  await utimes(abandoned, 0, 0);
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const other = new ExecutionCache(directory);
  const held = vi.fn(async () => [{ digest: artifact.digest }]);
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    await other.tidy(held as never);
    expect(await readdir(directory)).toHaveLength(1);
    await fs.rename(from, to);
  });
  await cache.file(artifact, async () => code);
  await other.tidy(held as never);
  expect(await readdir(directory)).toEqual([name]);
});
