import type postgres from "postgres";
import { expect, it } from "vitest";
import { type HeldGrant, stillHeld } from "../receive/grants.js";

const asked = {
  ref: 1,
  source_id: "crowd",
  grant_id: "grant",
  generation: 1,
  epoch: "epoch",
  baseline: 1,
  control_revision: 3,
};
const now = () => "2026-10-01T10:00:00Z";

// The row returned by the grant lock, with trust and time checks satisfied.
function locked(controls_pending: boolean | null, control_revision: number) {
  const row: Partial<HeldGrant> = {
    ...asked,
    state: "pending",
    expires_at: new Date("2026-10-02"),
    controls_pending,
    control_revision,
  };
  return Object.assign(async () => [{}], {
    unsafe: async () => [row],
  }) as unknown as postgres.TransactionSql;
}

it("admits a data page only after checking retained history and draining controls", async () => {
  expect(await stillHeld(locked(false, 3), asked, now)).toMatchObject(asked);
  expect(await stillHeld(locked(null, 3), asked, now)).toBeUndefined();
  expect(await stillHeld(locked(true, 3), asked, now)).toBeUndefined();
});

it("rejects a page sent before a control even after the last erasure landed", async () => {
  expect(await stillHeld(locked(false, 4), asked, now)).toBeUndefined();
});
