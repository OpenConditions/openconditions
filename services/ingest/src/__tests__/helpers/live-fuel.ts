import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Bundle } from "../../releases/bundle.js";
import { repoFeed } from "./catalog.js";
import { derived, type LiveService } from "./live-service.js";

/** A feed polled every two seconds whose provider asks for a key from release 2 on. Test-only. */

export const FUEL = "es-minetur-fuel";
/** The host it is asked at, wherever its publisher has it now. */
export const STATIONS = new URL(repoFeed(FUEL).endpoints["main"]!.url!).host;

/** Has the double answer for the provider, and publishes the release that asks for the key. */
export async function keyedFuel(live: LiveService): Promise<Bundle> {
  const stations = new URL(
    "../../../../../packages/fuel/src/__tests__/fixtures/minetur-stations.json",
    import.meta.url,
  );
  live.provider.serve(STATIONS, readFileSync(fileURLToPath(stations)));
  const release = await derived(live.image, 2, {
    files: {
      "feeds/fuel/es.jsonc": (text) =>
        text.replace('"cadenceSec": 1800', '"cadenceSec": 2').replace(
          '"format": "minetur",',
          `"format": "minetur",
             "auth": { "kind": "header-key", "header": "X-Api-Key", "credential": "api_key" },
             "credentials": { "api_key": { "title": "A key the image has never heard of" } },`,
        ),
    },
  });
  return live.publisher.publish(release);
}

/** Enters a key for it on the command line. */
export async function enterKey(live: LiveService, key: string, ...more: string[]) {
  const path = join(live.directory, "key");
  await writeFile(path, key);
  return live.instance(
    ...["credentials", "set", FUEL, "--value", `api_key=${path}`, ...more],
    ...["--reason", "a live test"],
  );
}

export const keysUsed = (live: LiveService) => live.provider.to(STATIONS).map(({ key }) => key);

/** The polls of it that were admitted: a tick while one runs is none. */
export const pollsOf = async (live: LiveService) => [
  ...(await live.db.sql<{ id: number; outcome: string; role: string }[]>`
    SELECT id::int, outcome, role FROM conditions.source_poll_attempt
     WHERE source = ${FUEL} AND outcome <> 'skipped_overlap' ORDER BY id`),
];
