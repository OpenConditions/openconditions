import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { formatResult, installConfiguration, type Phase, runChecks } from "./checks.js";
import { httpInstance } from "./http.js";

const PHASES: readonly Phase[] = ["install", "reinstall", "removed"];
const USAGE = `Usage:
  openmapx-acceptance.mjs --settings
  openmapx-acceptance.mjs --configuration [--instance-id <the instanceId setting>]
  openmapx-acceptance.mjs --api <base URL> --admin-cookie-file <file> --compose-file <file> --phase install|reinstall|removed
`;

function refuse(message: string): never {
  process.stderr.write(`${message}\n${USAGE}`);
  process.exit(2);
}

function readText(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    refuse(`Cannot read the ${what} ${path}: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
  }
}

async function main(): Promise<void> {
  let values: ReturnType<typeof parse>["values"];
  try {
    values = parse().values;
  } catch (error) {
    refuse((error as Error).message);
  }
  // The extension needs no setting beyond its required ones; the host asks all the same.
  if (values.settings) return;
  if (values.configuration) {
    const configuration = installConfiguration(
      values["instance-id"],
      process.env.INSTALL_SMOKE_STORE_EXTENSION_SETTINGS,
    );
    if (configuration) process.stdout.write(`${JSON.stringify(configuration, null, 2)}\n`);
    return;
  }
  const { api, phase } = values;
  const cookieFile = values["admin-cookie-file"];
  const composePath = values["compose-file"];
  if (!api || !cookieFile || !composePath || !phase) refuse("Missing an option.");
  if (!(PHASES as readonly string[]).includes(phase)) refuse(`Unknown phase "${phase}".`);
  let base: URL;
  try {
    base = new URL(api);
  } catch {
    refuse(`--api is not a URL: ${api}`);
  }
  if (base.protocol !== "https:" && base.protocol !== "http:")
    refuse("--api must be an HTTP(S) URL.");
  const cookie = readText(cookieFile, "admin cookie file").trim();
  if (!cookie || /[\r\n]/.test(cookie))
    refuse("The admin cookie file must hold one Cookie header value.");
  const composeFile = readText(composePath, "compose file");

  const results = await runChecks(httpInstance(base, cookie, composeFile), phase as Phase);
  for (const result of results) process.stdout.write(`${formatResult(result)}\n`);
  process.exitCode = results.every((result) => result.ok) ? 0 : 1;
}

function parse() {
  return parseArgs({
    options: {
      settings: { type: "boolean" },
      configuration: { type: "boolean" },
      "instance-id": { type: "string" },
      api: { type: "string" },
      "admin-cookie-file": { type: "string" },
      "compose-file": { type: "string" },
      phase: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
}

await main();
