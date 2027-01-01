import type { FeedBlock } from "@openconditions/core/server";
import type { AcquisitionPlan, FeedState } from "./plan.js";

const STANDING_STILL: Readonly<Record<FeedBlock, string>> = {
  paused: "paused",
  withdrawn: "their importer was withdrawn by its publisher",
  recovering: "the instance was restored and is held until it is resumed",
  unused: "what is selected of them serves nothing they are collected for",
  received: "a peer speaks for them here",
};

const names = (ids: readonly string[]) => ids.join(", ");

/** Says at the start what this process asks for and which selected feeds it leaves alone, and why. */
export function logAcquisition(
  plan: AcquisitionPlan,
  log: Pick<Console, "info" | "warn" | "error">,
): void {
  const ids = (feeds: readonly { id: string }[]) => feeds.map((feed) => feed.id);
  const say = (what: string, feeds: readonly string[]) => {
    if (feeds.length > 0) log.info(`[ingest] ${what} ${feeds.length} feed(s): ${names(feeds)}`);
  };
  say("polling", ids(plan.bulk));
  say("reading on demand from", ids(plan.onDemand));
  if (plan.role === "primary") say("leaving to the heavy process", ids(plan.delegated));
  const selected = (state: FeedState) =>
    [...plan.decisions.values()]
      .filter((d) => d.state === state && d.requested && (plan.role === "primary" || d.delegated))
      .map((d) => d.id);
  if (plan.bulk.length === 0 && plan.onDemand.length === 0) {
    log.warn("[ingest] no feed is approved for this process: it asks no publisher for data");
  }
  const held = selected("review_required").filter((id) => plan.decisions.get(id)?.held);
  if (held.length > 0) {
    log.warn(
      `[ingest] ${names(held)}: paused, a use is held back from the material kept. Settle each with instance preview --retained <feed id>`,
    );
  }
  const pending = selected("review_required").filter((id) => !held.includes(id));
  if (pending.length > 0) {
    log.warn(
      `[ingest] ${names(pending)}: selected but not approved. Read the current terms with instance preview --approve <feed id>`,
    );
  }
  for (const [state, why] of Object.entries(STANDING_STILL)) {
    const still = selected(state as FeedBlock);
    if (still.length > 0) log.warn(`[ingest] ${names(still)}: approved, and not polled: ${why}`);
  }
  const disabled = selected("disabled");
  if (disabled.length > 0) {
    log.warn(`[ingest] ${names(disabled)}: selected, and disabled in the catalogue`);
  }
  const unavailable = selected("unavailable");
  if (unavailable.length > 0) {
    log.warn(
      `[ingest] ${names(unavailable)}: selected, and not a feed the catalogue offers. Select an approved child of a feed registry by its own id`,
    );
  }
  for (const id of selected("unknown")) {
    log.error(
      plan.approvals.has(id)
        ? `[ingest] ${id} is no longer in the catalogue; it stays inactive`
        : `[ingest] ${id} matches no feed of the catalogue: check its spelling`,
    );
  }
}
