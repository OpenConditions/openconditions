import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const PG19 =
  "ghcr.io/baosystems/postgis:19-3.7@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731";

it.each([
  [undefined, "pg19", PG19],
  ["pg19", "pg19", PG19],
  [
    "pg18",
    "pg18",
    "ghcr.io/baosystems/postgis:18-3.7@sha256:33dc892c3ec28845dd63e562cdfaef69c8b1aaa99abbde08faab3eee2b768974",
  ],
  ["pg16", "pg16", "postgis/postgis:16-3.4"],
])("for %s selects %s outside Vitest in a real Node process", (profile, expected, image) => {
  const env = { ...process.env };
  if (profile === undefined) delete env["OC_TEST_POSTGIS_PROFILE"];
  else env["OC_TEST_POSTGIS_PROFILE"] = profile;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { postgisProfile, POSTGIS_IMAGES } from '@openconditions/test-database/profile';
    const profile = postgisProfile();
    console.log(JSON.stringify({ profile, image: POSTGIS_IMAGES[profile] }));
  `,
    ],
    { cwd: root, env, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  const selected = JSON.parse(result.stdout);
  expect(selected.profile).toBe(expected);
  expect(selected.image).toBe(image);
});

it.each(["", "PG19", "pg19 ", "toString", "unsupported"])(
  "rejects %s before a process reaches startup",
  (profile) => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { postgisProfile } from '@openconditions/test-database/profile';
    postgisProfile();
    console.log('would-start-container');
  `,
      ],
      { cwd: root, env: { ...process.env, OC_TEST_POSTGIS_PROFILE: profile }, encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unsupported OC_TEST_POSTGIS_PROFILE");
    expect(result.stdout).not.toContain("would-start-container");
  },
);
