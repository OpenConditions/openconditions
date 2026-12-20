import { setTimeout as delay } from "node:timers/promises";
import type { Instance, InstanceResponse } from "./checks.js";

const REQUEST_TIMEOUT_MS = 60_000;
const JSON_ACCEPT = "application/json";
/** Martin's vector tiles; anything else still reaches the check as a status. */
const TILE_ACCEPT = "application/x-protobuf, */*";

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
export function httpInstance(api: URL, cookie: string, composeFile: string): Instance {
  const send = (path: string, init: RequestInit) =>
    fetch(new URL(path, api), {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  const request = async (path: string, init: RequestInit) => response(await send(path, init));
  return {
    get: (path) => request(path, { headers: { Accept: JSON_ACCEPT } }),
    async getTile(path) {
      const res = await send(path, { headers: { Accept: TILE_ACCEPT } });
      await res.arrayBuffer();
      return { status: res.status };
    },
    adminGet: (path) =>
      request(path, {
        headers: { Accept: JSON_ACCEPT, Cookie: cookie },
      }),
    post: (path, body) =>
      request(path, {
        method: "POST",
        headers: { Accept: JSON_ACCEPT, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    composeFile,
    now: () => Date.now(),
    sleep: (ms) => delay(ms),
  };
}
