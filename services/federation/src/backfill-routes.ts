/**
 * GET /peer/backfill — the authenticated, tier-bounded history read. It is the
 * pull outbox with a LOWER TIME FLOOR: same RFC-9421-signed page, same composite
 * `(txid, seq)` cursor, but bounded to the caller's trust-tier window. Beyond the
 * window the page carries `beyondWindow: true` + the static `archive` (no
 * protocol — the peer fetches the GeoParquet files directly and checks each
 * against the SHA-256 the signed page states).
 *
 * The tier is authoritative from the PINNED peer record (T1), derived from the
 * signature's key — never a client-supplied field. An unsigned, bad-signature,
 * or unpinned request is a 401 on the whole page.
 */

import { wirePage } from "@openconditions/federation";
import type { FastifyInstance } from "fastify";
import { loadArchive } from "./archive.js";
import { readBackfill } from "./backfill.js";
import { OutboxQueryError, parseOutboxQuery } from "./outbox-query.js";
import { admitRead, type SignedReadContext, sendSignedRead } from "./signed-read.js";
import { warnWithheld } from "./withheld.js";

const BACKFILL_PATH = "/peer/backfill";

export interface BackfillRouteContext extends SignedReadContext {
  /** The base URL the static archive's files are served at, for beyond-window ranges. */
  archiveUrl: string;
  /** Tier-2 window override in seconds. */
  governanceWindowSec?: number;
}

export function registerBackfillRoutes(app: FastifyInstance, ctx: BackfillRouteContext): void {
  app.get(BACKFILL_PATH, async (req, reply) => {
    const peer = await admitRead(ctx, req, reply, "backfill");
    if (peer === null) return reply;

    let parsed: ReturnType<typeof parseOutboxQuery>;
    try {
      parsed = parseOutboxQuery(req.query as Record<string, unknown>);
    } catch (err) {
      if (err instanceof OutboxQueryError) {
        return reply.status(400).send({ error: err.message });
      }
      throw err;
    }

    const read = await readBackfill(ctx.sql, {
      ...parsed,
      tier: peer.trustTier,
      partOf: `${ctx.baseUrl}${BACKFILL_PATH}`,
      archive: await loadArchive(ctx.sql, ctx.archiveUrl),
      now: ctx.now(),
      governanceWindowSec: ctx.governanceWindowSec,
    });
    warnWithheld(read.withheld);
    // Sign the whole page, including its cursor and any archive redirect and hashes.
    return sendSignedRead(ctx, req, reply, wirePage(read));
  });
}
