import { POSTGIS_IMAGES, type PostgisProfile } from "@openconditions/test-database";
import { GenericContainer, Wait } from "testcontainers";

/** Each benchmark owns its server and decides whether to override autovacuum. */
export function startBenchmarkPostgis(
  profile: PostgisProfile,
  buffersMb: number,
  vacuum?: "autovacuum=off" | `autovacuum_naptime=${number}s`,
) {
  return new GenericContainer(POSTGIS_IMAGES[profile])
    .withEnvironment({ POSTGRES_DB: "bench", POSTGRES_USER: "bench", POSTGRES_PASSWORD: "bench" })
    .withCommand([
      "postgres",
      "-c",
      `shared_buffers=${buffersMb}MB`,
      "-c",
      "wal_compression=zstd",
      "-c",
      "checkpoint_timeout=1h",
      "-c",
      "max_wal_size=4GB",
      ...(vacuum ? ["-c", vacuum] : []),
    ])
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(120_000)
    .start();
}
