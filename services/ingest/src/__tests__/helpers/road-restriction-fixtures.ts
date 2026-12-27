import { readFileSync } from "node:fs";

const fixtures = new URL("../../../../../packages/roads/src/__tests__/fixtures/", import.meta.url);

export const V2 = "https://tie.digitraffic.fi/api/traffic-message/v2";
export const ROADWORKS = `${V2}/roadworks`;
export const EMPTY = { type: "FeatureCollection", features: [] };
export type Collection = { type: string; features: Array<Record<string, unknown>> };

export function roadworks(): Collection {
  return JSON.parse(readFileSync(new URL("digitraffic/v2-restrictions.json", fixtures), "utf8"));
}

export function ndwRestrictionsXml(): string {
  return readFileSync(new URL("ndw/restrictions-v3.xml", fixtures), "utf8");
}

/** Serve every configured partition; only the roadworks URL carries records. */
export function serve(payload: unknown, opts: { etag?: string } = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    const body = url.startsWith(ROADWORKS) ? payload : EMPTY;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", ...(opts.etag ? { etag: opts.etag } : {}) },
    });
  }) as unknown as typeof fetch;
}
