import type postgres from "postgres";
import { expect, it } from "vitest";
import { runRawCommand } from "../ops/raw.js";

const hash = "3".repeat(64);

it.each([
  ["gc", "--dryrun"],
  ["gc", "--dry-run", "now"],
  ["unpin", hash, "--source"],
  ["unpin", hash, "--source", ""],
  ["unpin", hash, "--source", "a", "--source", "b"],
  ["pin", hash, "--fixture", "--source", "a"],
  ["forget-missing", "--source=one", "--apply"],
  ["forget-missing", "--apply", "-x"],
  ["replay", "one", "--from", "2026-03-01", "--to"],
])(
  "rejects malformed raw arguments before accessing the archive (case %#): %s",
  async (...args) => {
    const sql = (() => {
      throw new Error("unexpected database access");
    }) as unknown as postgres.Sql;
    const lines: string[] = [];
    expect(
      await runRawCommand(sql, args, (line) => lines.push(line), {
        OPENCONDITIONS_RAW_DIR: "/dev/null/archive",
      }),
    ).toBe(2);
    expect(lines[0]).toMatch(/^usage:/);
  },
);
