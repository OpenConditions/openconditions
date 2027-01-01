import { fileURLToPath } from "node:url";
import type { Facts } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { writeArtifact } from "../../../tools/build-importers.js";
import type { InstalledArtifact } from "../../importers/artifacts.js";
import type { PlannedRequest } from "../../importers/operations.js";
import type { OperationPort } from "../../importers/plan.js";
import type { Misdeed } from "../importers/ledger-importer.js";
import { repoFeed } from "./catalog.js";

const source = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));

/** The ledger reader built with the state versions it writes and reads. */
export function buildLedger(
  directory: string,
  version: number,
  reads: number[],
): Promise<InstalledArtifact> {
  const state = { version, reads };
  return writeArtifact({
    family: "hazards/geonet",
    entry: [
      `import ${source("../../importers/child/seal.ts")};`,
      `import { ledger } from ${source("../importers/ledger-importer.ts")};`,
      `import { serve } from ${source("../../importers/child/serve.ts")};`,
      `await serve(ledger(${JSON.stringify(state)}));`,
    ].join("\n"),
    directory,
    name: (digest) => `ledger-${digest.slice(0, 12)}.mjs`,
    slots: [{ slot: "hazards/geonet", modes: ["full"], decoders: [], plan: true, state }],
  });
}

export const ledgerFeed = (misdeed?: Misdeed): CatalogFeed => {
  const feed = repoFeed("nz-geonet-quakes");
  return { ...feed, extrasAllow: misdeed ? [misdeed] : [] };
};

export const ledgerFacts = (fetchedAt: string): Facts => ({ fetchedAt, retained: [] });

/** Answers every request at once, with a list of two events for the first. */
export function ledgerPort(over: Partial<OperationPort> = {}): OperationPort & {
  asked: PlannedRequest[];
} {
  const asked: PlannedRequest[] = [];
  return {
    asked,
    async perform(request) {
      asked.push(request);
      return {
        status: 200,
        body: Buffer.from('{"features":["2026p000001","2026p000002"]}'),
        fetchedAt: "2026-12-31T08:00:00Z",
      };
    },
    ...over,
  };
}
