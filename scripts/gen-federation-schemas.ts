import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contractSchemas } from "@openconditions/federation";

/**
 * The published JSON Schemas of the federation contract, one per message,
 * rendered from the schemas the services check with. `--write` regenerates
 * them; without it the script lists stale files and exits 1.
 */

const DIR = fileURLToPath(new URL("../packages/federation/schemas/", import.meta.url));

/** Every schema file name mapped to its rendered content. */
export function renderFederationSchemas(): Map<string, string> {
  return new Map(
    [...contractSchemas()].map(([name, schema]) => [
      `${name}.json`,
      `${JSON.stringify(schema, null, 2)}\n`,
    ]),
  );
}

/** Schema files whose committed content differs from the render, or that nothing renders any more. */
export function staleFederationSchemas(dir = DIR): string[] {
  const rendered = renderFederationSchemas();
  const committed = new Set(
    (() => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    })(),
  );
  const stale = [...rendered].filter(
    ([name, content]) => !committed.has(name) || readFileSync(join(dir, name), "utf8") !== content,
  );
  return [...stale.map(([name]) => name), ...[...committed].filter((name) => !rendered.has(name))];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--write")) {
    rmSync(DIR, { recursive: true, force: true });
    mkdirSync(DIR, { recursive: true });
    for (const [name, content] of renderFederationSchemas())
      writeFileSync(join(DIR, name), content);
  } else {
    const stale = staleFederationSchemas();
    if (stale.length > 0) {
      console.error(`stale federation schemas (run pnpm gen:federation): ${stale.join(", ")}`);
      process.exitCode = 1;
    }
  }
}
