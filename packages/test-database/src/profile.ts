import type postgres from "postgres";

export type PostgisProfile = "pg16" | "pg18" | "pg19";

const MAJORS: Record<PostgisProfile, number> = { pg16: 16, pg18: 18, pg19: 19 };

/** The image each test profile runs. CI uses PG19, on the image that OpenMapX installs. */
export const POSTGIS_IMAGES: Record<PostgisProfile, string> = {
  pg16: "postgis/postgis:16-3.4",
  pg18: "ghcr.io/baosystems/postgis:18-3.7@sha256:33dc892c3ec28845dd63e562cdfaef69c8b1aaa99abbde08faab3eee2b768974",
  pg19: "ghcr.io/baosystems/postgis:19-3.7@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731",
};

/** Read before constructing a container; PG19 when unset. */
export function postgisProfile(): PostgisProfile {
  const profile = process.env["OC_TEST_POSTGIS_PROFILE"] ?? "pg19";
  if (!Object.hasOwn(POSTGIS_IMAGES, profile)) {
    throw new Error(`Unsupported OC_TEST_POSTGIS_PROFILE: ${profile}`);
  }
  return profile as PostgisProfile;
}

export function runsProfile(serverVersionNum: unknown, profile: PostgisProfile): boolean {
  return (
    typeof serverVersionNum === "string" &&
    /^\d+$/.test(serverVersionNum) &&
    Number.isSafeInteger(Number(serverVersionNum)) &&
    Math.floor(Number(serverVersionNum) / 10000) === MAJORS[profile]
  );
}

/** Verify this owned server before migrations or test transactions, then record its identity. */
export async function assertPostgisProfile(
  sql: postgres.Sql,
  profile: PostgisProfile,
  owner: { fixture: string; containerId: string },
): Promise<void> {
  const [{ server_version_num } = {}] = await sql`SHOW server_version_num`;
  if (!runsProfile(server_version_num, profile)) {
    throw new Error(`Unexpected PostgreSQL version for ${profile}: ${String(server_version_num)}`);
  }
  console.info(
    "POSTGIS_PROFILE_VERIFIED",
    JSON.stringify({
      ...owner,
      profile,
      requestedImage: POSTGIS_IMAGES[profile],
      server_version_num,
    }),
  );
}
