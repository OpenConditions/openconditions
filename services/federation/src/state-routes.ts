/**
 * GET /peer/state and POST /peer/records — the publisher's present state of
 * its records, for a subscriber to compare its copies with after its journal
 * cannot tell it enough: after the publisher's journal started over (a new
 * epoch, or a cursor ahead of it), and after a page said the subscriber's
 * cursor was beyond its window (deletes and erasures are in no archive).
 *
 * `/peer/state` lists the live records the outbox may carry to the requester,
 * filtered as its journal reads are, as `(id, revision, recordedAt)` in byte
 * order of their ids; `/peer/records` answers for named records with the
 * entry the journal would carry for each now (`readRecordState`,
 * `readRecords`). Both sit behind the gates `/peer/backfill` has: a signed
 * request from a pinned peer not blocked here (and mutual TLS when its pin
 * asks for it), one journal read of its tier's budget per request, and an
 * answer signed and bound to the request. They serve what the outbox serves
 * that peer, older than its journal window included: the window bounds the
 * journal, not what the peer may hold.
 */

import { readRecordState, readRecords, readRecordsRequest } from "@openconditions/federation";
import type { FastifyInstance } from "fastify";
import { OutboxQueryError, parseStateQuery } from "./outbox-query.js";
import { admitRead, type SignedReadContext, sendSignedRead } from "./signed-read.js";
import { warnWithheld } from "./withheld.js";

export const STATE_PATH = "/peer/state";
export const RECORDS_PATH = "/peer/records";

export type StateRouteContext = SignedReadContext;

export function registerStateRoutes(app: FastifyInstance, ctx: StateRouteContext): void {
  app.get(STATE_PATH, async (req, reply) => {
    if ((await admitRead(ctx, req, reply, "journal read")) === null) return reply;
    let parsed: ReturnType<typeof parseStateQuery>;
    try {
      parsed = parseStateQuery(req.query as Record<string, unknown>);
    } catch (err) {
      if (err instanceof OutboxQueryError) return reply.status(400).send({ error: err.message });
      throw err;
    }
    const page = await readRecordState(ctx.sql, {
      ...parsed,
      partOf: `${ctx.baseUrl}${STATE_PATH}`,
      now: ctx.now(),
    });
    return sendSignedRead(ctx, req, reply, page);
  });

  app.post(RECORDS_PATH, async (req, reply) => {
    const body = (req.body as Buffer | undefined) ?? Buffer.alloc(0);
    if ((await admitRead(ctx, req, reply, "journal read", body)) === null) return reply;
    let request: unknown;
    try {
      request = JSON.parse(body.toString("utf8"));
    } catch {
      return reply.status(400).send({ error: "request body is not valid JSON" });
    }
    const asked = readRecordsRequest(request);
    if (!asked.ok) return reply.status(400).send({ error: asked.reason });
    const { page, withheld } = await readRecords(ctx.sql, {
      cls: asked.value.cls,
      ids: asked.value.ids,
      now: ctx.now(),
    });
    warnWithheld(withheld);
    return sendSignedRead(ctx, req, reply, page);
  });
}
