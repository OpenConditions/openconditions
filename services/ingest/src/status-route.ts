import type { FastifyInstance } from "fastify";
import { scopeOf } from "./api/scope.js";
import type { WorkAuthority } from "./authority/lease.js";

export interface StatusDeps {
  authority: Pick<WorkAuthority, "assured">;
  /** Whether this process waits for the role another one still has. */
  standby: () => boolean;
  /** Whether it says so, where a platform overlaps the two (`OPENCONDITIONS_INGEST_HANDOVER_MS`). */
  handover: boolean;
  /** Whether a restored instance still waits for its operator, and answers nothing else. */
  recovering: () => boolean;
  /** Whether no importer works here: it serves what is stored, and nothing new comes in. */
  halted: () => boolean;
  /** The revision this process follows at which a use was last taken away. */
  restricted: () => number;
}

/**
 * `GET /status`, by which a platform tells whether the process is of use. One that
 * should hold its role and cannot be sure of it is not: it asks no publisher,
 * stores nothing and is about to end. One whose importers stand still is fit all the
 * same, since another start would not help it: it says so without the reason,
 * which is the operator's to read. `restricted` is another number whenever a use
 * was taken away: whoever keeps a copy of an answer, or something derived from one,
 * drops it then. An operator is told as well which address the request counts for,
 * the one thing that shows whether the proxies in front are named as they are:
 * the log holds no address.
 */
export function registerStatusRoute(app: FastifyInstance, deps: StatusDeps): void {
  app.get("/status", async (req, reply) => {
    const standby = deps.standby();
    const fit = standby || deps.authority.assured;
    return reply.status(fit ? 200 : 503).send({
      status: fit ? "ok" : "role_lost",
      service: "openconditions-ingest",
      ...(deps.handover && { work: standby ? "standby" : "active" }),
      ...(deps.recovering() && { recovery: "held" }),
      ...(deps.halted() && { importers: "halted" }),
      restricted: deps.restricted(),
      ...(scopeOf(req) === "operator" && { client: req.ip }),
    });
  });
}
