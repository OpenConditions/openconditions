import { readFileSync, writeFileSync } from "node:fs";
import { COMPOSE_SERVICES, renderComposeFiles } from "./lib/compose-file.mjs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const manifests = Object.fromEntries(
  COMPOSE_SERVICES.map((service) => [
    service,
    JSON.parse(read(`services/${service}/service.json`)),
  ]),
);
const release = JSON.parse(read(`docs/release-notes/${manifests.ingest.version}.json`));
for (const [path, next] of Object.entries(renderComposeFiles(manifests, release))) {
  if (process.argv.includes("--write")) {
    writeFileSync(new URL(path, root), next);
    console.log(`✓ wrote ${path}`);
  } else if (read(path) === next) {
    console.log(`✓ ${path} matches the service manifests and release pins`);
  } else {
    console.error(`✗ ${path} differs from its inputs: run pnpm gen:compose`);
    process.exitCode = 1;
  }
}
