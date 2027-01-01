import { capacityGuard, tryOut } from "../instance/activate.js";
import { withCapacity } from "../instance/admission.js";
import type { Basis, InstanceContext, ReleaseView } from "../instance/basis.js";
import { type Change, InvalidChange } from "../instance/configuration.js";
import { prepare } from "../instance/preview.js";
import { verifiedOffers } from "../releases/trust.js";

/**
 * A held installation schedules nothing. Check what it will actually run,
 * including auxiliary readers and the assignments of absent processes.
 * Neither a previous owner nor a trial before a restart can vouch for it now.
 */
export async function recoveryTrial(
  ctx: InstanceContext,
  basis: Basis,
  target: ReleaseView,
  change: Change,
) {
  const { recovery, ...active } = basis;
  if (recovery?.resumedAt !== null) throw new InvalidChange("the recovery hold changed");
  const offers = (await verifiedOffers(ctx.env, basis.trust, target.release.voucher)) ?? new Map();
  const held = prepare(ctx, basis, change, target, { offers });
  // As on a new installation, require the entire release to pass. Retain the
  // approved selection for cost comparisons, with no workload running yet.
  const ready = {
    ...prepare(ctx, { ...active, installed: undefined }, change, target, { offers }),
    before: held.plan,
  };
  const { blockers, capacity, digest } = await withCapacity(ctx, ready);
  if (blockers.length) {
    throw new InvalidChange(
      blockers.map(({ message, remedy }) => `${message}; ${remedy}`).join(". "),
    );
  }
  if (capacity?.uncertain.length) {
    throw new InvalidChange(`${capacity.uncertain.join(". ")}. Pause those feeds before resuming.`);
  }
  const trial = await tryOut(ctx, ready, undefined);
  if (trial.blockers.length) {
    throw new InvalidChange(
      trial.blockers.map(({ message, remedy }) => `${message}; ${remedy}`).join(". "),
    );
  }
  return {
    held: { ...held, concerned: ready.concerned },
    ready,
    owners: trial.owners,
    waiting: trial.waiting,
    recheck: capacityGuard(ctx, ready, { capacity, digest }),
  };
}
