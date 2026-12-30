import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import type { ParkingCatalogFeed } from "@openconditions/parking";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import type { TestDatabase } from "@openconditions/test-database";
import type { FastifyInstance } from "fastify";
import { permitAcquisition } from "../acquisition/permit.js";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { repoFeed } from "./helpers/catalog.js";

export function taipeiFeed() {
  const base = permitAcquisition(
    structuredClone(repoFeed("tw-tpe-pma-parking")),
  ) as ParkingCatalogFeed;
  delete base.disabled;
  return base;
}

export function taipeiFixture(role: "sites" | "status") {
  return readFileSync(
    new URL(
      `../../../../packages/parking/src/__tests__/fixtures/taipei-${role}.xml`,
      import.meta.url,
    ),
  );
}

export async function prepareTaipeiApp(
  app: FastifyInstance,
  db: TestDatabase,
  base: ParkingCatalogFeed,
  now: () => Date,
) {
  const registry = productionRegistry();
  await ensureObservationPartitions(db.sql, {
    classes: retentionClasses(registry),
    now: now(),
  });
  await syncSources(db.sql, [base]);
  registerScope(app, undefined);
  registerApiRoutes(app, db.sql, { registry, catalog: { sources: [base] }, now });
  await app.ready();
}
