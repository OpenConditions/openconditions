/**
 * Boot entry for the federation service: takes the single-process lock, opens
 * the shared postgres pool, waits until the ingest service has migrated the
 * database to this build's schema version, builds the Fastify app, and
 * listens. Tests import build() from server.ts instead of running this file.
 */

import {
  assertStoredCodesRegistered,
  closeServer,
  coreLog,
  createManagedScheduler,
  resolveInstanceId,
  schemaWaitTimeoutMs,
  waitForInstanceId,
  waitForRecovery,
  waitForSchemaVersion,
  waitForSecretsKeyCheck,
} from "@openconditions/core/server";
import {
  advanceJournalSeenXid,
  assertInstanceKeysOpen,
  closeLapsedGrants,
  createInMemoryRateLimiter,
  disposeBatch,
  ensureJournalEpoch,
  expireSubscriptions,
  InMemoryNonceStore,
  type JournalLagWatch,
  journalLagNotice,
  KEY_PUBLICATION_LEAD_DAYS,
  loadSigningKey,
  maintainInstanceKey,
  pruneNonces,
  REGISTRY_SYNC_INTERVAL_HOURS,
  readFenceHolder,
  readJournalLag,
  reclaimReceived,
  reconcileGrants,
  runWebhookDeliveryCycle,
  suspectedOverlaps,
} from "@openconditions/federation";
import { guardedFetch, requireCredential } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { writeBatchSizeFromEnv } from "@openconditions/storage";
import postgres from "postgres";
import { resolveFederationSettings } from "./config.js";
import { federationPoolOptions, pullPools } from "./db.js";
import { disableExchange } from "./disable-exchange.js";
import { implausibleGeometry } from "./geometry.js";
import { outboxFloorIso } from "./outbox-window.js";
import { PeerBook } from "./peer-book.js";
import { peerFetch } from "./peer-egress.js";
import { PeerPull } from "./peer-pull.js";
import { refreshPeers } from "./peering.js";
import { holdProcessLock } from "./process-lock.js";
import { offerOf } from "./pull-routes.js";
import { scheduleDataPull } from "./pull-timer.js";
import { REGISTRY_RETRY_MS, RegistryDiscovery } from "./registry.js";
import { build } from "./server.js";
import { noteSettings } from "./settings-note.js";
import { warnWithheld } from "./withheld.js";

/** How many days before the registry's trusted root expires each sync warns about it. */
const REGISTRY_ROOT_WARN_DAYS = 30;

const PORT = parseInt(process.env["PORT"] || "4300", 10);
const HOST = process.env["HOST"] || "0.0.0.0";

/** How often the webhook push cron drains active webhook subscriptions. */
const WEBHOOK_CYCLE_MS = 5_000;

/** How often the transaction id the database has reached is noted. */
const SEEN_XID_CYCLE_MS = 24 * 60 * 60 * 1000;

/** How often each pinned peer's capabilities are re-verified and its subscriptions mended. */
const CAPABILITIES_CYCLE_MS = 60 * 60 * 1000;
/** The first wait before peer upkeep that left a peer unverified is tried again. */
const UPKEEP_RETRY_MS = 60 * 1000;

/** How often the instance key is checked for rotation. */
const KEY_CYCLE_MS = 6 * 60 * 60 * 1000;

/** How often grants that lapsed are closed, and how often what nobody is shown any more is deleted. */
const GRANTS_CYCLE_MS = 60_000;
const RECLAIM_CYCLE_MS = 5 * 60 * 1000;

/** How often the journal's fence lag is checked against the convergence bound. */
const LAG_CYCLE_MS = 60_000;

/** How often subscriptions whose lease ran out are deleted. */
const EXPIRY_CYCLE_MS = 60 * 60 * 1000;

async function boot() {
  const url = requireCredential(process.env, "DATABASE_URL");
  // A malformed timeout or write batch size, and with federation enabled a missing or malformed
  // secrets key or actor, fails boot before the database is read.
  const schemaWaitMs = schemaWaitTimeoutMs(process.env, "OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS");
  // Only an operator's erasure writes in batches: read here, or a malformed
  // size would first fail on one.
  writeBatchSizeFromEnv(process.env);
  // Required whether or not federation is enabled: the journal and the
  // archives it keeps hold this instance's record ids.
  const instanceId = resolveInstanceId(process.env);
  const settings = resolveFederationSettings(process.env);
  let waiting = false;
  const lock = await holdProcessLock(url, {
    onWait: () => {
      if (!waiting) coreLog.info("[federation-api] another federation process runs; waiting");
      waiting = true;
    },
    onLost: (reason) => {
      coreLog.error("[federation-api] lost the single-process lock; stopping:", reason);
      process.exit(1);
    },
  });

  // Requests and batched crons only: a statement past 30 s or a lock wait past
  // 10 s fails rather than holding one of the pool's connections. Startup
  // parameters, as the database and role may be shared with another application.
  const options = federationPoolOptions(process.env);
  const pools = settings.enabled && settings.peers.length > 0 ? pullPools(options) : undefined;
  const sql = postgres(url, pools?.api ?? options);
  const controlSql = pools ? postgres(url, pools.control) : sql;
  // The ingest service migrates; this service only reads the version it reached.
  await waitForSchemaVersion(sql, {
    timeoutMs: schemaWaitMs,
    onWait: (found, expected) =>
      coreLog.info(
        `[federation-api] waiting for the ingest service to migrate the database to ${expected.tag}: ${found}`,
      ),
  });
  coreLog.info("[federation-api] database schema is at this build's version");
  // An instance id other than the one the ingest service sealed stops the boot.
  await waitForInstanceId(sql, instanceId, {
    timeoutMs: schemaWaitMs,
    onWait: () =>
      coreLog.info("[federation-api] waiting for the ingest service to seal the instance id"),
  });
  // A restored instance answers no peer and takes nothing of one before every
  // later denial, erasure and block is in.
  await waitForRecovery(sql, {
    onWait: () =>
      coreLog.info(
        "[federation-api] waiting: the instance was restored and is held until it is resumed",
      ),
  });
  await assertStoredCodesRegistered(sql, productionRegistry());

  // The journal must belong to the database's current history before anything
  // reads it: after a restore, a timeline change or the operator's request a
  // new epoch starts, which voids every peer's place in it. Whether or not
  // federation is enabled, as the capture writes the journal regardless.
  await ensureJournalEpoch(sql, {
    now: new Date().toISOString(),
    log: (line) => coreLog.warn(`[federation-api] ${line}`),
  });

  // All periodic and retry timers are owned by one scheduler closed in `close()`.
  const scheduler = createManagedScheduler();

  // An erasure can outlive a subscription or the service that received it.
  // Resume promptly, including while exchange is disabled. Never occupy
  // the connection reserved for controls.
  scheduler.every("peer-erasures", 1000, async (signal) => {
    const until = performance.now() + 500;
    for (let turn = 0; turn < 32 && !signal.aborted && performance.now() < until; turn++) {
      if (!(await disposeBatch(sql))) break;
    }
  });

  if (!settings.enabled) {
    const cleanup = () => disableExchange(sql, new Date().toISOString());
    await cleanup();
    scheduler.every("reclaim", RECLAIM_CYCLE_MS, cleanup, {
      onError: (err) => coreLog.error("[federation-api] disabled cleanup failed:", err),
    });
  }

  // Key upkeep: the instance key is rotated well before it expires, the new
  // one endorsed by the old so peers follow it. Once at boot, before the app
  // is built (which makes sure a key exists and so finds it current), so a
  // key created or rotated at boot is logged as on the timer.
  if (settings.enabled) {
    // The ingest service seals the key check right after migrating; a key
    // other than the ingest service's stops the boot before an instance key
    // is sealed, and so does one that cannot open the stored instance keys.
    await waitForSecretsKeyCheck(sql, settings.secretsKey, {
      timeoutMs: schemaWaitMs,
      onWait: () =>
        coreLog.info("[federation-api] waiting for the ingest service to seal the key check"),
    });
    await assertInstanceKeysOpen(sql, settings.secretsKey);
    await noteSettings(sql, settings);
    const { instanceId: actorInstanceId } = settings.actor;
    const maintainKey = async () => {
      try {
        const kept = await maintainInstanceKey(
          sql,
          settings.secretsKey,
          new Date().toISOString(),
          actorInstanceId,
        );
        if (kept.status !== "current") {
          // A first key signs at once; a rotated one only after peers had time to read it.
          const signsFrom = new Date(
            kept.key.notBefore.getTime() + KEY_PUBLICATION_LEAD_DAYS * 86_400_000,
          );
          const signing =
            kept.status === "rotated" ? `signing from ${signsFrom.toISOString()}` : "signing now";
          coreLog.info(
            `[federation-api] instance key ${kept.status}: ${kept.key.keyId}, valid until ` +
              `${kept.key.notAfter.toISOString()}, ${signing}`,
          );
        }
      } catch (err) {
        coreLog.error("[federation-api] instance key upkeep failed:", err);
      }
    };
    await maintainKey();
    scheduler.every("key", KEY_CYCLE_MS, maintainKey);
  }

  // One per-peer limiter for what peers ask of this instance: their pushes to
  // the inbox and their journal reads. This instance's own pull is not metered.
  const rateLimiter = createInMemoryRateLimiter();
  const peers = await PeerBook.load(sql, settings.peers);
  // Pages never take the last two connections: a check, an erasure and a
  // landing each still get theirs.
  const app = await build({
    sql,
    settings,
    rateLimiter,
    peers,
    pagesAtOnce: Math.max(1, sql.options.max - 2),
  });

  // Webhook push cron: brings a change sooner than the pull. Egress is SSRF-guarded
  // (peerFetch), and a run only advances a subscription's cursor on a 2xx. What
  // a dropped push carried, the pull brings.
  if (settings.enabled) {
    const partOf = `${settings.actor.baseUrl}/peer/outbox`;
    const egress = peerFetch(settings);
    // A subscriber is pushed its pinned tier's window, as it is served
    // everywhere else, and nothing once it is no longer pinned.
    const floorFor = (peerId: string) => {
      const tier = peers.find(peerId)?.trustTier;
      return tier === undefined ? null : outboxFloorIso(tier, new Date().toISOString());
    };
    // An inbox that asked to retry later is left alone that long.
    const backoff = new Map<string, number>();
    // Cycles may overlap, so an inbox that does not answer delays no other peer;
    // no peer is ever in two of them, so none can regress its own cursor or
    // failure counter.
    const busy = new Set<string>();
    const runCycle = async () => {
      try {
        const signingKey = await loadSigningKey(sql, settings.secretsKey, new Date().toISOString());
        if (!signingKey) return;
        const pushed = await runWebhookDeliveryCycle(sql, {
          signingKey,
          fetchImpl: egress,
          partOf,
          floorFor,
          findPeer: (id) => peers.find(id),
          backoff,
          busy,
        });
        warnWithheld(pushed.withheld);
        for (const { subscriptionId, peerId, httpStatus } of pushed.disabled) {
          coreLog.warn(
            `[federation-api] push to ${peerId} disabled after repeated failures ` +
              `(subscription ${subscriptionId}, last answer ${httpStatus ?? "none"}): ` +
              "it stays off until the peer mends its subscription; what it pulls is unaffected",
          );
        }
      } catch (err) {
        coreLog.error("[federation-api] webhook cycle failed:", err);
      }
    };
    scheduler.every("webhook", WEBHOOK_CYCLE_MS, runCycle, { singleFlight: false });
  }

  // How far the transaction ids got, noted at boot and daily, so the next boot
  // can tell they went back.
  const noteSeenXid = async () => {
    try {
      await advanceJournalSeenXid(sql);
    } catch (err) {
      coreLog.error("[federation-api] noting the journal's transaction ids failed:", err);
    }
  };
  void noteSeenXid();
  scheduler.every("seen-xid", SEEN_XID_CYCLE_MS, noteSeenXid);

  // Lease expiry: a subscription its peer stopped renewing is deleted, at boot
  // and hourly, so this instance stops delivering to a peer that went away.
  // Single-flight.
  let expiryRunning = false;
  const runExpiry = async () => {
    if (scheduler.isClosed || expiryRunning) return;
    expiryRunning = true;
    try {
      const expired = await expireSubscriptions(sql, new Date().toISOString());
      for (const { id, peerId } of expired) {
        coreLog.info(`[federation-api] subscription ${id} of ${peerId} expired: not renewed`);
      }
    } catch (err) {
      coreLog.error("[federation-api] subscription expiry failed:", err);
    } finally {
      expiryRunning = false;
    }
  };
  void runExpiry();
  scheduler.every("expiry", EXPIRY_CYCLE_MS, runExpiry);

  // Lag check: the journal's fence holds back every committed entry while an
  // older write transaction is open anywhere on the server. Warns while that
  // lasts longer than the convergence bound this instance advertises, naming
  // the session that holds it where this role may see it. Single-flight.
  if (settings.enabled) {
    const boundSec = settings.actor.capabilities.convergenceBound;
    let watch: JournalLagWatch = { warnedAt: null };
    const checkLag = async () => {
      try {
        const nowIso = new Date().toISOString();
        const lag = await readJournalLag(sql, nowIso);
        const decided = journalLagNotice(watch, lag.lagSec, boundSec, Date.parse(nowIso));
        watch = decided.watch;
        if (decided.notice === "warn") {
          const holder = await readFenceHolder(sql);
          const held =
            holder === null
              ? ""
              : `; held by ${holder.applicationName ?? "a session this role cannot see"}` +
                (holder.xactStart === null
                  ? ""
                  : `, its transaction open ${Math.round(
                      (Date.parse(nowIso) - Date.parse(holder.xactStart)) / 1000,
                    )} s`);
          coreLog.warn(
            `[federation-api] journal entries held back ${lag.lagSec} s, past the ` +
              `convergence bound of ${boundSec} s${held}`,
          );
        } else if (decided.notice === "recovered") {
          coreLog.info("[federation-api] journal lag back within the convergence bound");
        }
      } catch (err) {
        coreLog.error("[federation-api] journal lag check failed:", err);
      }
    };
    scheduler.every("lag", LAG_CYCLE_MS, checkLag);
  }

  // Peer upkeep: what each pinned peer's actor document advertises, verified
  // against its pin and negotiated, at boot and hourly after. Its records are
  // admitted against them; a peer not yet verified is asked to retry its
  // inbox delivery. A peer this instance subscribes to is kept pushing to its
  // inbox: a subscription missing, changed or disabled there is mended. A run
  // in which a peer could not be verified or a subscription not kept is tried
  // again after a minute, then after twice as long each time up to the hour,
  // so a peer that was down at boot is not left unverified for an hour.
  if (settings.enabled) {
    const egress = peerFetch(settings);
    let upkeepRunning = false;
    let upkeepRetryMs = UPKEEP_RETRY_MS;
    const refreshAll = async () => {
      if (scheduler.isClosed || upkeepRunning) return;
      upkeepRunning = true;
      let complete = false;
      try {
        const results = await refreshPeers(sql, settings, peers, {
          fetchImpl: egress,
          now: new Date().toISOString(),
        });
        complete = results.every((r) => r.capabilities.ok && r.subscription?.ok !== false);
        for (const { peer, capabilities, subscription } of results) {
          if (!capabilities.ok) {
            coreLog.warn(
              `[federation-api] capabilities of ${peer} not refreshed: ${capabilities.reason}`,
            );
          }
          if (subscription !== undefined && !subscription.ok) {
            coreLog.warn(
              `[federation-api] subscription at ${peer} not kept: ${subscription.reason}`,
            );
          } else if (subscription?.ok && subscription.status !== "unchanged") {
            coreLog.info(`[federation-api] subscription at ${peer} ${subscription.status}`);
          }
        }
      } catch (err) {
        coreLog.error("[federation-api] peer upkeep failed:", err);
      } finally {
        upkeepRunning = false;
        const next = complete ? CAPABILITIES_CYCLE_MS : upkeepRetryMs;
        upkeepRetryMs = complete
          ? UPKEEP_RETRY_MS
          : Math.min(upkeepRetryMs * 2, CAPABILITIES_CYCLE_MS);
        if (!scheduler.isClosed) {
          scheduler.after("capabilities", next, refreshAll, {
            unref: true,
            onError: (err) => coreLog.error("[federation-api] peer upkeep failed:", err),
          });
        }
      }
    };
    void refreshAll();

    // Registry discovery: daily, and an hour after a sync that failed. The
    // peers a verified sync found are verified and kept up like the
    // configured ones from then on, and stored beside the registry cache:
    // when the first sync after boot fails, the stored ones are taken back.
    // The registry is fetched through the egress guard, without the client
    // certificate peers are shown.
    const registry = settings.registry;
    if (registry !== undefined) {
      const discovery = new RegistryDiscovery(
        peers,
        registry,
        settings.actor.instanceId,
        guardedFetch(),
      );
      const syncRegistryNow = async () => {
        if (scheduler.isClosed) return;
        let next = REGISTRY_SYNC_INTERVAL_HOURS * 60 * 60 * 1000;
        try {
          const { added, removed, changed, storeError, rootExpires } = await discovery.sync(
            new Date().toISOString(),
          );
          if (
            rootExpires !== undefined &&
            Date.parse(rootExpires) - Date.now() < REGISTRY_ROOT_WARN_DAYS * 86_400_000
          ) {
            coreLog.warn(
              `[federation-api] registry: its trusted root expires ${rootExpires}; once it has, ` +
                "no sync verifies until the registry publishes a newer root",
            );
          }
          if (added.length + removed.length + changed.length > 0) {
            coreLog.info(
              `[federation-api] registry: added ${added.join(", ") || "none"}, ` +
                `removed ${removed.join(", ") || "none"}, changed ${changed.join(", ") || "none"}`,
            );
            void refreshAll();
          }
          if (storeError !== undefined) {
            coreLog.warn(
              `[federation-api] registry: the verified peers could not be stored in ` +
                `${discovery.file}, so a restart while the registry fails starts without them: ` +
                storeError,
            );
          }
        } catch (err) {
          next = REGISTRY_RETRY_MS;
          const restored = await discovery.restore(new Date().toISOString());
          if (restored.status === "restored") {
            coreLog.warn(
              `[federation-api] registry sync failed; the ${restored.peers} peers of the ` +
                `verified sync of ${restored.syncedAt}, stored in ${restored.file}, stay:`,
              err,
            );
            if (restored.peers > 0) void refreshAll();
          } else if (restored.status === "absent") {
            coreLog.error(
              "[federation-api] registry sync failed, and no verified sync is stored: " +
                "no peer of the registry is known until one succeeds:",
              err,
            );
          } else if (restored.status === "expired" || restored.status === "other-root") {
            coreLog.warn(
              restored.status === "expired"
                ? `[federation-api] the stored peers of the last verified sync in ${restored.file} ` +
                    `are older than the registry metadata allows (its targets metadata ` +
                    `${restored.expires === null ? "states no expiry" : `expired ${restored.expires}`}): ` +
                    "they are not taken back"
                : `[federation-api] the stored peers of the last verified sync in ${restored.file} ` +
                    "were verified under another registry root than the one configured: " +
                    "they are not taken back",
            );
            coreLog.error(
              "[federation-api] registry sync failed: no peer of the registry is known " +
                "until one succeeds:",
              err,
            );
          } else if (restored.status === "unreadable") {
            coreLog.warn(
              `[federation-api] the stored peers of the last verified sync in ${restored.file} ` +
                `are ignored: ${restored.error}`,
            );
            coreLog.error(
              "[federation-api] registry sync failed: no peer of the registry is known " +
                "until one succeeds:",
              err,
            );
          } else {
            const expired = discovery.expire(new Date().toISOString());
            if (expired !== undefined) {
              coreLog.error(
                `[federation-api] registry sync failed, and the targets metadata its ` +
                  `${expired.peers} peers came from expired ${expired.expires}: they are no ` +
                  "longer trusted until a sync succeeds:",
                err,
              );
              void refreshAll();
            } else {
              coreLog.error(
                `[federation-api] registry sync failed; the ${peers.discovered().length} peers ` +
                  "of the last verified sync stay:",
                err,
              );
            }
          }
        } finally {
          if (!scheduler.isClosed) {
            scheduler.after("registry", next, syncRegistryNow, {
              onError: (err) => coreLog.error("[federation-api] registry sync failed:", err),
            });
          }
        }
      };
      void syncRegistryNow().catch((err) => {
        coreLog.error("[federation-api] registry sync failed:", err);
      });
    }
  }

  // What peers were granted here: a grant the operator no longer offers, or
  // whose source's rights are gone, is refused at once wherever it is used, and
  // closed here so it is on record as ended.
  if (settings.enabled) {
    const { secretsKey, actor } = settings;
    const cursor = {};
    const closeGrants = async () => {
      const closed = await closeLapsedGrants(
        {
          sql,
          key: secretsKey,
          origin: actor.instanceId,
          now: () => new Date().toISOString(),
          offerTo: (audience) => offerOf(peers.find(audience)),
        },
        cursor,
      );
      if (closed > 0) coreLog.info(`[federation-api] ${closed} grants of peers ended`);
    };
    scheduler.every("grants", GRANTS_CYCLE_MS, closeGrants, {
      onError: (err) => coreLog.error("[federation-api] closing grants failed:", err),
    });
  }

  // Pull: one loop per peer this instance receives from or holds something of,
  // each with its own pace, so a peer that is slow, failing or far behind delays
  // no other. What a configuration no longer asks for and what has run out is
  // closed first and again with every clean-up, which hides it whether or not
  // any peer answers.
  if (settings.enabled) {
    const egress = peerFetch(settings);
    const controlFetch = peerFetch(settings);
    const now = () => new Date().toISOString();
    const log = {
      info: (line: string) => coreLog.info(`[federation-api] ${line}`),
      warn: (line: string) => coreLog.warn(`[federation-api] ${line}`),
    };
    // An answer is signed over the request it answers, so a process remembers enough of them by itself.
    const nonceStore = new InMemoryNonceStore();
    const wanted = new Map(settings.peers.map((peer) => [peer.instanceId, peer.receive ?? []]));
    const reconcile = async () => {
      const closed = await reconcileGrants(sql, wanted, [...wanted.keys()], now());
      if (closed.released > 0) {
        log.info(`${closed.released} grants no longer configured were released`);
      }
      if (closed.expired > 0) log.warn(`${closed.expired} grants of peers ran out`);
      if (closed.untrusted > 0) {
        log.info(`what ${closed.untrusted} grants of former peers brought is deleted`);
      }
    };
    await reconcile();
    const holding = new Set(
      (await sql<{ origin: string }[]>`SELECT DISTINCT origin FROM conditions.peer_grant`).map(
        (row) => row.origin,
      ),
    );
    for (const [instanceId, receive] of wanted) {
      if (receive.length === 0 && !holding.has(instanceId)) continue;
      const pull = new PeerPull(
        {
          sql,
          registry: productionRegistry(),
          localInstanceId: settings.actor.instanceId,
          controlSql,
          controlFetch,
          signingKey: (pool) => loadSigningKey(pool, settings.secretsKey, now()),
          fetchImpl: egress,
          nonceStore,
          now,
          implausible: implausibleGeometry,
          log,
        },
        receive,
      );
      scheduler.every(
        `control:${instanceId}`,
        1000,
        async () => {
          const peer = [...peers.forExchange("all")].find((p) => p.instanceId === instanceId);
          if (peer) await pull.controlRound(peer);
        },
        {
          onError: (err) =>
            coreLog.error(`[federation-api] control check of ${instanceId} failed:`, err),
        },
      );
      pull.deps.wake = scheduleDataPull(
        scheduler,
        `pull:${instanceId}`,
        async () => {
          const peer = [...peers.forExchange("all")].find((p) => p.instanceId === instanceId);
          return peer === undefined ? 60_000 : pull.round(peer);
        },
        (err) => coreLog.error(`[federation-api] pull of ${instanceId} failed:`, err),
        Math.random() * 2000,
      );
    }

    // What is hidden for good is deleted a batch at a time, apart from what is landing.
    let overlapsSaid = "";
    scheduler.every(
      "reclaim",
      RECLAIM_CYCLE_MS,
      async () => {
        await reconcile();
        await pruneNonces(sql, now());
        const started = performance.now();
        const gone = await reclaimReceived(sql, { now: now(), historyBudgetMs: 1000 });
        const total =
          gone.members + gone.records + gone.events + gone.grants + gone.gaps + gone.marks;
        if (total > 0) {
          const elapsed = Math.ceil(performance.now() - started);
          log.info(
            `reclaimed ${gone.records} received records, ${gone.events} events, ${gone.gaps} gaps and ${gone.marks} marks in ${elapsed} ms`,
          );
        }
        const overlaps = (await suspectedOverlaps(sql))
          .map(
            (o) =>
              `${o.sourceId} of ${o.origin} and ${o.otherId}${o.otherOrigin === null ? "" : ` of ${o.otherOrigin}`}`,
          )
          .join("; ");
        if (overlaps !== "" && overlaps !== overlapsSaid) {
          log.warn(`may be one source shown twice, choose one origin for both: ${overlaps}`);
        }
        overlapsSaid = overlaps;
      },
      {
        onError: (err) =>
          coreLog.error("[federation-api] reclaiming received records failed:", err),
      },
    );
  }

  const close = async () => {
    scheduler.close();
    await closeServer(app);
    // A statement whose client is gone ends with its connection.
    if (controlSql !== sql) await controlSql.end({ timeout: 5 });
    await sql.end({ timeout: 5 });
    await lock.release();
  };
  process.on("SIGTERM", close);
  process.on("SIGINT", close);

  await app.listen({ port: PORT, host: HOST });
  coreLog.info(`[federation-api] listening on ${HOST}:${PORT}`);
}

boot().catch((err) => {
  coreLog.error("[federation-api] fatal:", err);
  process.exit(1);
});
