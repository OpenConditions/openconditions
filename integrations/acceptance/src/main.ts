import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  type Instance,
  type InstanceResponse,
  installSettings,
  type Phase,
  runChecks,
} from "./checks.js";

const PHASES: readonly Phase[] = ["install", "reinstall", "removed"];
const REQUEST_TIMEOUT_MS = 60_000;
const USAGE = `Usage:
  openmapx-acceptance.mjs --settings
  openmapx-acceptance.mjs --api <base URL> --admin-cookie-file <file> --compose-file <file> --phase install|reinstall|removed
`;

function refuse(message: string): never {
  process.stderr.write(`${message}\n${USAGE}`);
  process.exit(2);
}

async function response(res: Response): Promise<InstanceResponse> {
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("json")) {
    return { status: res.status, body: text };
  }
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

/**
 * The instance over HTTP. TLS trust is Node's: a caller that serves a private
 * certificate authority sets `NODE_EXTRA_CA_CERTS`.
 */
function httpInstance(api: URL, cookie: string, composeFile: string): Instance {
  const request = async (path: string, init: RequestInit) =>
    response(
      await fetch(new URL(path, api), {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    );
  return {
    get: (path) => request(path, { headers: { Accept: "application/json" } }),
    adminGet: (path) =>
      request(path, {
        headers: {
          Accept: "application/json",
          Cookie: cookie,
          // The service log route runs an operation of the operations agent and
          // asks for a fresh key; the other administrator reads ignore it.
          "Idempotency-Key": `openmapx-acceptance-${randomUUID()}`,
        },
      }),
    post: (path, body) =>
      request(path, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    composeFile,
    sleep: (ms) => delay(ms),
  };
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
  if (values.settings) {
    for (const line of installSettings()) process.stdout.write(`${line}\n`);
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
  for (const result of results) {
    process.stdout.write(
      result.ok
        ? `ok ${result.id} ${result.name}\n`
        : `not ok ${result.id} ${result.name}: ${result.detail}\n`,
    );
  }
  process.exitCode = results.every((result) => result.ok) ? 0 : 1;
}

function parse() {
  return parseArgs({
    options: {
      settings: { type: "boolean" },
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
