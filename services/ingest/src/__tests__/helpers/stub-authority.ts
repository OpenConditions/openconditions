/** A role and a permit for tests without a database; nothing checks them there. Test-only. */
import type { IngestRole } from "@openconditions/core/server";
import type { WorkAuthority } from "../../authority/lease.js";
import type { WorkPermit } from "../../authority/permit.js";
import type { Work } from "../../authority/work.js";
import type { PollAttempt } from "../../pipeline/run-types.js";

export const stubAuthority = (role: IngestRole = "primary", assured = true): WorkAuthority => ({
  owner: { role, incarnation: 1, holder: "stub" },
  assured,
  signal: new AbortController().signal,
  store: {} as never,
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
  publisher: { accounts: [] },
});

/** Admitted work nothing checks: what an attempt is to the stages that only read it. */
const stubWork = (permit: WorkPermit): Work => ({
  permit,
  closed: false,
  gate: async () => () => {},
  signal: new AbortController().signal,
  commit: async (write) => write({} as never),
  close: async () => {},
});

export const stubAttempt = ({ permit, at }: { permit: WorkPermit; at: string }): PollAttempt => ({
  ...stubWork(permit),
  id: permit.attemptId,
  at,
});

/** `authority/work.js` for a suite without a database: every feed is admitted. */
export const admittingAll = (work: typeof import("../../authority/work.js")) => ({
  ...work,
  admit: async () => ({ permit: stubPermit("stub") }),
});

/** `authority/permit.js` for the same: no effect is refused and every attempt closes. */
export const guardingNothing = (permit: typeof import("../../authority/permit.js")) => ({
  ...permit,
  guardEffects: async () => {},
  closeSuperseded: async () => true,
});

/** `authority/dispatch.js` for the same: every request may go out. */
export const sendingAll = () => ({
  workGate: () => ({ gate: async () => () => {}, drained: async () => {} }),
});
