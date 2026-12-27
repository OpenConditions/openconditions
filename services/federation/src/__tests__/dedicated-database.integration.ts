import { runMigrations } from "@openconditions/core/server";
import { ensurePostgis } from "@openconditions/test-database";
import {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  postgisProfile,
} from "@openconditions/test-database/profile";
import postgres from "postgres";
import { GenericContainer, Wait } from "testcontainers";
import { afterAll } from "vitest";

/** Register teardown before setup so a failed migration or app boot also releases earlier resources. */
export function suiteResources() {
  const resources = new AsyncDisposableStack();
  afterAll(() => resources.disposeAsync(), 30_000);
  return resources;
}

/** Each suite needs its own server because the journal fence reads the server-wide xmin. */
export async function dedicatedServer(resources: AsyncDisposableStack, database: string) {
  const profile = postgisProfile();
  const container = await new GenericContainer(POSTGIS_IMAGES[profile])
    .withEnvironment({ POSTGRES_DB: database, POSTGRES_USER: "oc", POSTGRES_PASSWORD: "oc" })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  resources.defer(async () => {
    await container.stop();
  });
  const server = `postgres://oc:oc@${container.getHost()}:${container.getMappedPort(5432)}`;
  const verify = (sql: postgres.Sql, fixture: string) =>
    assertPostgisProfile(sql, profile, { fixture, containerId: container.getId() });
  return { server, verify };
}

export async function dedicatedDatabase(
  resources: AsyncDisposableStack,
  fixture: string,
  pool: { max: number; onnotice?: () => void },
) {
  const { server, verify } = await dedicatedServer(resources, "conditions_test");
  const url = `${server}/conditions_test`;
  const sql = postgres(url, pool);
  resources.defer(() => sql.end());
  await verify(sql, fixture);
  await ensurePostgis(url);
  await runMigrations(url);
  return sql;
}
