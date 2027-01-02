import type { FeedEndpoint, FetchFn } from "./catalog/types.js";
import { digestPayload } from "./digest.js";
import { PageCoverage } from "./fetch-coverage.js";
import { collectionFeatures, geofaDigest, geofaFeatures } from "./geofa.js";
import { jsonOf } from "./values.js";

/**
 * Pages through the reviewed layer within its bounds and proves the pages whole:
 * against the reviewed publication's count and digest, else against the count
 * the service gives before and after, each record once. WFS paging is not
 * transaction safe, so only the reviewed publication may withdraw anything. What
 * the records say, their order and reference system included, is their reader's
 * to judge.
 */
export async function fetchGeofa(
  feedId: string,
  url: string,
  config: NonNullable<FeedEndpoint["geofa"]>,
  fetcher: FetchFn,
) {
  const q = config.qualification;
  const pageSize = config.pageSize ?? 500;
  if (!q && !config.nonWithdrawing)
    throw new Error("GeoFA: acquisition qualification required; no provider requests made");
  const base = new URL(url);
  if (
    base.searchParams.get("typeNames") !== "fkg:fkg.t_5607_ladefacilitet" ||
    base.searchParams.get("sortBy") !== "objekt_id" ||
    base.searchParams.get("srsName") !== "EPSG:4326"
  )
    throw new Error("GeoFA: current sorted EPSG:4326 layer required");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 900_000);
  const buffers: Buffer[] = [];
  const urls: string[] = [];
  const payloads = [];
  let bytes = 0;
  // One that withdraws nothing may list a facility once for each of its versions.
  const coverage = new PageCoverage(feedId, {
    changes: config.nonWithdrawing === true,
    idPath: "properties.objekt_id",
  });
  try {
    // Hits bound traversal coverage, not transaction consistency. Only an independently
    // qualified digest may grant withdrawal authority.
    const hits = async () => {
      const u = new URL(base);
      for (const key of [
        "count",
        "startIndex",
        "propertyName",
        "outputFormat",
        "sortBy",
        "srsName",
      ])
        u.searchParams.delete(key);
      u.searchParams.set("resultType", "hits");
      const response = await fetcher(u.toString(), { signal: controller.signal });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`GeoFA: hits HTTP ${response.status}`);
      }
      let text = "";
      if (!response.body) throw new Error("GeoFA: missing hits body");
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 32 * 1024 * 1024 || text.length + chunk.length > 65536) {
          controller.abort();
          throw new Error("GeoFA: hits byte bound exceeded");
        }
        text += Buffer.from(chunk).toString("utf8");
      }
      const match = /numberMatched=["'](\d+)["']/.exec(text);
      const count = match ? Number(match[1]) : NaN;
      if (!Number.isSafeInteger(count) || count < 1 || count > 49000)
        throw new Error("GeoFA: invalid or empty hits count");
      return count;
    };
    const expected = q?.count ?? (await hits());
    let count = 0;
    for (let page = 0; page < 100; page++) {
      const next = new URL(base);
      next.searchParams.set("count", String(pageSize));
      next.searchParams.set("startIndex", String(count));
      const response = await fetcher(next.toString(), { signal: controller.signal });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`GeoFA: page failed HTTP ${response.status}; retry on next daily poll`);
      }
      const chunks: Uint8Array[] = [];
      if (!response.body) throw new Error("GeoFA: missing body");
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 32 * 1024 * 1024) {
          controller.abort();
          throw new Error("GeoFA: byte bound exceeded");
        }
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);
      const doc = jsonOf(buffer, "GeoFA: the page");
      const rows = collectionFeatures(doc);
      coverage.page(rows, undefined);
      buffers.push(buffer);
      urls.push(next.toString());
      payloads.push(digestPayload(next.toString(), buffer));
      count += rows.length;
      if ((rows.length === 0 && count !== expected) || rows.length > pageSize || count > expected)
        throw new Error("GeoFA: generation count changed");
      if (count === expected || (rows.length < pageSize && !config.nonWithdrawing)) {
        if (count !== expected || (q && geofaDigest(geofaFeatures(buffers)) !== q.sha256))
          throw new Error("GeoFA: incomplete or changed qualified generation");
        if (!q && (await hits()) !== expected) throw new Error("GeoFA: hits count changed");
        return { buffers, urls, payloads };
      }
    }
    throw new Error("GeoFA: page bound exceeded");
  } finally {
    clearTimeout(timer);
  }
}
