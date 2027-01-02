import { writeJmaCheckpoint } from "@openconditions/hazards";
import { plannedBy } from "@openconditions/importer-contract";
import type {
  AcquisitionPort,
  FetchGuardOptions,
  LookupFn,
} from "@openconditions/ingest-framework";
import { slotOf } from "../../domains.js";
import type { PlannedRequest } from "../../importers/operations.js";
import { type Acquired, acquire } from "../../importers/plan.js";
import type { ImporterRunner } from "../../importers/runner.js";
import {
  type JmaDownload,
  type JmaDownloadStore,
  jmaPort as portOf,
} from "../../pipeline/jma-answers.js";
import { repoFeed } from "./catalog.js";

const slot = slotOf(repoFeed("jp-jma-quakes"));
export const JMA_ROOT = "https://www.data.jma.go.jp/developer/xml/";
const lookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

interface PortOptions {
  store: JmaDownloadStore;
  now: () => number;
  fetch: typeof fetch;
  egress?: string;
  signal?: AbortSignal;
  work?: Pick<FetchGuardOptions, "dispatch" | "metered">;
}

export function jmaPort({ egress = "test", signal, ...opts }: PortOptions): AcquisitionPort {
  const limits = slot.acquisition;
  if (limits === undefined) throw new Error("JMA has no acquisition");
  return portOf({
    ...opts,
    egress,
    limits,
    lookup,
    signal: signal ?? AbortSignal.timeout(30_000),
  });
}

/** One JMA poll up to its decode, the last one at `asOf`; without it, there was none. */
export async function jmaPoll(
  importers: ImporterRunner,
  opts: PortOptions & { product?: "quakes" | "alerts"; asOf?: number },
): Promise<Acquired & { port: AcquisitionPort }> {
  const port = jmaPort(opts);
  const feed = repoFeed(`jp-jma-${opts.product ?? "quakes"}`);
  if (plannedBy(slot, feed) === undefined) throw new Error("JMA is not planned");
  try {
    const acquired = await acquire(importers, {
      feed,
      facts: { fetchedAt: new Date(opts.now()).toISOString() },
      port,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.asOf === undefined
        ? {}
        : {
            state: {
              version: 1,
              revision: "1",
              asOf: new Date(opts.asOf).toISOString(),
              data: writeJmaCheckpoint({ native: { products: {}, areas: {} }, withheld: {} }, 1000),
            },
          }),
    });
    return { ...acquired, port };
  } finally {
    await port.close();
  }
}

/** One request as {@link Operations} would build it. */
export function jmaRequest(operation: "index" | "report", name: string): PlannedRequest {
  const descriptor = slot.operations?.[operation];
  if (descriptor === undefined) throw new Error(`JMA has no ${operation}`);
  const url = `${JMA_ROOT}${operation === "index" ? "feed" : "data"}/${name}.xml`;
  return {
    operation,
    arguments: operation === "index" ? { channel: name } : { message: name },
    descriptor: { ...descriptor, method: "GET", url },
    url,
  };
}

/** Makes one request and keeps its answer as if its reader had read it whole. */
export async function jmaRead(
  port: AcquisitionPort,
  operation: "index" | "report",
  name: string,
  publishedAt = "2026-11-07T01:00:00Z",
): Promise<Buffer> {
  const request = jmaRequest(operation, name);
  try {
    const answer = await port.perform(request);
    const read = { receipt: 0, ...(operation === "index" ? { publishedAt } : {}) };
    await port.settle([{ ...answer, request, read }]);
    return answer.body as Buffer;
  } finally {
    await port.close();
  }
}

/** A store in memory, for what does not depend on the database. */
export function memoryStore(
  over: Partial<JmaDownloadStore> = {},
): JmaDownloadStore & { kept: Map<string, JmaDownload> } {
  const kept = new Map<string, JmaDownload>();
  return {
    kept,
    claim: async () => {},
    hold: async (url) => kept.get(url),
    save: async (url, value) => void kept.set(url, value),
    release: async () => {},
    reserve: async () => "2026-11-07",
    settle: async () => {},
    ...over,
  };
}
