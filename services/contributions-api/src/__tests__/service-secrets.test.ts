import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { resolveGrantSecret } from "../attester/grant.js";
import { resolveReviewerToken } from "../reviewer/auth.js";

/** A secret mounted the way OpenMapX mounts a vault secret: a file, named by `<KEY>_FILE`. */
function secretFile(name: string, value: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "oc-secret-")), name);
  writeFileSync(file, `${value}\n`);
  return file;
}

const SECRET = "0123456789abcdef0123456789abcdef";

describe("contributions-api secrets", () => {
  test("the grant secret is read from OPENCONDITIONS_GRANT_SECRET_FILE", () => {
    const warn = vi.fn();
    const env = {
      NODE_ENV: "production",
      OPENCONDITIONS_GRANT_SECRET_FILE: secretFile("OPENCONDITIONS_GRANT_SECRET", SECRET),
    };
    expect(new TextDecoder().decode(resolveGrantSecret(env, warn))).toBe(SECRET);
    expect(warn).not.toHaveBeenCalled();
  });

  test("the reviewer token is read from OPENCONDITIONS_REVIEWER_TOKEN_FILE", () => {
    const warn = vi.fn();
    const env = {
      NODE_ENV: "production",
      OPENCONDITIONS_REVIEWER_TOKEN_FILE: secretFile("OPENCONDITIONS_REVIEWER_TOKEN", SECRET),
    };
    expect(resolveReviewerToken(env, warn)).toBe(SECRET);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([
    ["OPENCONDITIONS_GRANT_SECRET", resolveGrantSecret],
    ["OPENCONDITIONS_REVIEWER_TOKEN", resolveReviewerToken],
  ])("a %s short enough to guess is refused, in development as well", (name, resolve) => {
    const short = SECRET.slice(1);
    for (const env of [
      { [name]: short },
      { [`${name}_FILE`]: secretFile(name, short) },
      { [name]: short, NODE_ENV: "production" },
    ]) {
      const refused = () => resolve(env, vi.fn());
      expect(refused).toThrow(`${name} must be at least 32 characters`);
      expect(refused).not.toThrow(short);
    }
  });

  test("a set but unreadable secret file is reported as such, not as a missing secret", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "oc-secret-")), "absent");
    expect(() =>
      resolveGrantSecret({ OPENCONDITIONS_GRANT_SECRET_FILE: missing }, vi.fn()),
    ).toThrow(/OPENCONDITIONS_GRANT_SECRET_FILE .*ENOENT/);
    expect(() =>
      resolveReviewerToken({ OPENCONDITIONS_REVIEWER_TOKEN_FILE: missing }, vi.fn()),
    ).toThrow(/OPENCONDITIONS_REVIEWER_TOKEN_FILE .*ENOENT/);
  });
});
