/**
 * OpenConditions adapter integration: reads the OpenConditions HTTP API at a host-approved
 * HTTPS endpoint or the resolved local ingest service and registers its
 * road-conditions, fuel-stations, parking-sites, charging-sites, cameras,
 * message-signs, road-weather, service-vehicles, border-crossings and hazards
 * providers.
 *
 * The data sources are the instance's own: the integration reads its
 * `/sources` list at setup and every five minutes after, and supplies it with
 * `ctx.setDataSources` (the manifest sets `runtimeDataSources`). Setup waits
 * up to three seconds for the first list so credits and legal pages are
 * complete as soon as the providers serve. The providers fail closed: until
 * the first list arrives nothing can be credited or gated by the data-use
 * policy, so they serve nothing (road reads reject, as in an outage, since an
 * empty answer would say there are no conditions; other domains answer
 * unavailable); after it, they serve only the records of the sources the host
 * accepted.
 * The public catalogue can list restricted sources. The adapter excludes
 * them from remote results even if the server advertises operator scope.
 *
 * Only local ingest receives the operator token. With neither endpoint,
 * report an unconfigured integration without starting the source poller.
 */
import type { IntegrationContext } from "@openmapx/integration-sdk";
import { createBorderCrossingProvider } from "./border/provider.js";
import { createCameraProvider } from "./cameras/provider.js";
import { createChargingSiteProvider } from "./charging/provider.js";
import { createOpenConditionsClient } from "./client.js";
import { createSiteEvidenceReader } from "./evidence/read.js";
import { createFuelStationProvider } from "./fuel/provider.js";
import { createHazardsProvider } from "./hazards/provider.js";
import { createParkingSiteProvider } from "./parking/provider.js";
import { createRoadConditionsProvider } from "./road-conditions/provider.js";
import { createRoadWeatherProvider } from "./road-weather/provider.js";
import { createMessageSignProvider } from "./signs/provider.js";
import { createLiveSources, createSourceScopes, startSourceSync } from "./sources.js";
import { createServiceVehicleProvider } from "./vehicles/provider.js";

/** How long setup waits for the first `/sources` list before registering the providers. */
const FIRST_SOURCES_WAIT_MS = 3_000;

/** How long the custom health check waits for the ingest service's `/status` endpoint. */
const HEALTH_CHECK_TIMEOUT_MS = 5_000;

export async function setup(ctx: IntegrationContext): Promise<void> {
  const remote = ctx.config.remoteEndpoint;
  const url = typeof remote === "string" ? URL.parse(remote) : null;
  if (
    remote !== undefined &&
    remote !== "" &&
    (typeof remote !== "string" ||
      !/^https:\/\/[^/@?#\s\\][^@?#\s\\]*$/.test(remote) ||
      !url ||
      url.protocol !== "https:" ||
      url.username ||
      url.password)
  ) {
    ctx.registerHealthCheck(async () => ({
      status: "unconfigured",
      error: "Set a valid HTTPS remote endpoint without credentials, query or fragment.",
    }));
    return;
  }
  const service = url ? { url: url.href } : ctx.getRequiredService("openconditions-ingest");
  if (!service) {
    ctx.registerHealthCheck(async () => ({
      status: "unconfigured",
      error: "Enable openconditions-ingest or set the remote OpenConditions endpoint.",
    }));
    return;
  }
  const client = createOpenConditionsClient(
    service,
    url ? null : await ctx.secrets.get("operatorToken"),
    ctx.http,
  );
  if (!client) return;

  ctx.registerHealthCheck(async () => {
    const start = Date.now();
    try {
      // Recovery and importer repair need a live process, so both can return HTTP 200.
      const state = await client.get<{ status?: string; recovery?: string; importers?: string }>(
        "/status",
        undefined,
        { timeoutMs: HEALTH_CHECK_TIMEOUT_MS },
      );
      if (state?.status !== "ok") throw new Error("OpenConditions did not confirm readiness.");
      if (state.recovery === "held") throw new Error("OpenConditions is held for recovery.");
      if (state.importers === "halted") {
        throw new Error("OpenConditions importers are halted. Only stored data is available.");
      }
      return { status: "up", responseTime: Date.now() - start };
    } catch (error) {
      return {
        status: "down",
        responseTime: Date.now() - start,
        error: error instanceof Error ? error.message : "OpenConditions ingest health check failed",
      };
    }
  });

  const sources = createLiveSources();
  const scopes = createSourceScopes();
  const sync = startSourceSync(ctx, client, {
    publicOnly: url !== null,
    onSources: (list) => sources.update(list),
    onDescribed: (list) => {
      scopes.update(list);
      sources.updateDescribed(list);
    },
    onCrowd: (credit) => sources.updateCrowd(credit),
  });
  let waited: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    sync.first,
    new Promise<void>((resolve) => {
      waited = setTimeout(resolve, FIRST_SOURCES_WAIT_MS);
      waited.unref?.();
    }),
  ]);
  clearTimeout(waited);

  // The coverage report asks the place providers together; they share one read.
  const evidence = createSiteEvidenceReader(client, scopes);
  ctx.registerRoadConditionsProvider(
    createRoadConditionsProvider(client, sources, { log: ctx.log }),
  );
  ctx.registerFuelStationProvider(createFuelStationProvider(client, sources, { evidence }));
  ctx.registerParkingSiteProvider(createParkingSiteProvider(client, sources, { evidence }));
  ctx.registerChargingSiteProvider(createChargingSiteProvider(client, sources, { evidence }));
  ctx.registerCameraProvider(
    createCameraProvider(client, sources, { evidence, publicOnly: url !== null }),
  );
  ctx.registerMessageSignProvider(createMessageSignProvider(client, sources));
  ctx.registerRoadWeatherProvider(createRoadWeatherProvider(client, sources));
  ctx.registerServiceVehicleProvider(createServiceVehicleProvider(client, sources));
  ctx.registerBorderCrossingProvider(createBorderCrossingProvider(client, sources));
  ctx.registerHazardsProvider(createHazardsProvider(client, sources));
}
