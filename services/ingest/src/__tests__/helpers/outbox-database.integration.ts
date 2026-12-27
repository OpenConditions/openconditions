import { runMigrations } from "@openconditions/core/server";
import { ensurePostgis, type TestDatabase } from "@openconditions/test-database";
import {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  postgisProfile,
} from "@openconditions/test-database/profile";
import postgres from "postgres";
import { GenericContainer, Wait } from "testcontainers";

// Outbox visibility depends on the server-wide xmin, not just this database.
// Keep other suites' transactions outside this fixture's federation horizon.
export async function startOutboxDatabase(fixture: string): Promise<TestDatabase> {
  const profile = postgisProfile();
  const container = await new GenericContainer(POSTGIS_IMAGES[profile])
    .withEnvironment({
      POSTGRES_DB: "conditions_test",
      POSTGRES_USER: "oc",
      POSTGRES_PASSWORD: "oc",
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const url = `postgres://oc:oc@${container.getHost()}:${container.getMappedPort(5432)}/conditions_test`;
  const sql = postgres(url, { max: 4, onnotice: () => {} });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await sql.end();
    } finally {
      await container.stop();
    }
  };
  try {
    await assertPostgisProfile(sql, profile, {
      fixture,
      containerId: container.getId(),
    });
    await ensurePostgis(url);
    await runMigrations(url);
    return { sql, url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
