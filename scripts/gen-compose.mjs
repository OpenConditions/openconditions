import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { COMPOSE_FILE, COMPOSE_SERVICES, renderComposeFile } from "./lib/compose-file.mjs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const next = renderComposeFile(
  Object.fromEntries(
    COMPOSE_SERVICES.map((service) => [
      service,
      JSON.parse(read(`services/${service}/service.json`)),
    ]),
  ),
);

if (process.argv.includes("--write")) {
  writeFileSync(fileURLToPath(new URL(COMPOSE_FILE, root)), next);
  console.log(`✓ wrote ${COMPOSE_FILE}`);
} else if (read(COMPOSE_FILE) === next) {
  console.log(`✓ ${COMPOSE_FILE} matches the service manifests`);
} else {
  console.error(`✗ ${COMPOSE_FILE} differs from the service manifests: run pnpm gen:compose`);
  process.exitCode = 1;
}
