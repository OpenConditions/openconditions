/** A role and a permit for tests without a database; nothing checks them there. Test-only. */
import type { IngestRole } from "@openconditions/core/server";
import type { WorkAuthority } from "../../authority/lease.js";
import type { WorkPermit } from "../../authority/permit.js";

export const stubAuthority = (role: IngestRole = "primary", assured = true): WorkAuthority => ({
  owner: { role, incarnation: 1, holder: "stub" },
  assured,
  signal: new AbortController().signal,
});

export const stubPermit = (sourceId: string, attemptId = 1): WorkPermit => ({
  attemptId,
  sourceId,
  scope: "source",
  purpose: "poll",
  role: "primary",
  incarnation: 1,
  approvalEpoch: 0,
  generation: 1,
});

/** `authority/permit.js` for a suite that has no database to ask: every feed is admitted. */
export const admittingAll = (permit: typeof import("../../authority/permit.js")) => ({
  ...permit,
  admitWork: async (_sql: unknown, _authority: unknown, { feed }: { feed: { id: string } }) => ({
    permit: stubPermit(feed.id),
  }),
  guardEffects: async () => {},
  closeSuperseded: async () => true,
});

/** `authority/dispatch.js` for the same: every request may go out. */
export const sendingAll = () => ({
  workGate: () => ({ gate: async () => () => {}, drained: async () => {} }),
});
