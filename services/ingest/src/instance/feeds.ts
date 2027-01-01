import type { FeedBlock, IngestRole } from "@openconditions/core/server";
import { scheduleOf } from "../acquisition/execution.js";
import { type FeedState, type HeldUse, planAcquisition } from "../acquisition/plan.js";
import type { ReviewChange, ReviewDescription } from "../acquisition/review.js";
import { policiesOf } from "../acquisition/stored.js";
import { feedAccounts } from "../credentials/requirements.js";
import type { CredentialGap } from "../credentials/source.js";
import { type Basis, type InstanceContext, selectUnder } from "./basis.js";
import { InvalidChange } from "./configuration.js";
import { type RetainedMaterial, retainedMaterial } from "./material.js";

/** One feed of the installed release or of the instance's own, as its operator decides about it. */
export interface FeedView {
  id: string;
  name: string;
  domain: string;
  product: string;
  operator: string;
  country?: string;
  state: FeedState;
  selected: boolean;
  role: IngestRole;
  blocked?: FeedBlock;
  /** Why the release keeps it switched off. */
  disabled?: string;
  /** Whether the instance defines it itself. */
  own: boolean;
  cadenceSec: number;
  /** The provider accounts it goes by. */
  accounts: string[];
  /** What it has no credentials to go by for. */
  credentials?: CredentialGap;
  /** The review that approves it; absent where none can, or while a use is held back. */
  review?: string;
  /** What is held back of the material kept. */
  held?: HeldUse;
}

/** The same with what a review covers: the terms, what is asked, where and how, and as whom. */
export interface FeedDetail extends FeedView {
  description?: ReviewDescription;
  /** What changed since the last approval. */
  changes?: ReviewChange[];
  /** What is kept of a feed with a use held back. */
  kept?: RetainedMaterial;
}

function views(ctx: InstanceContext, basis: Basis): Map<string, FeedDetail> {
  const { installed, configuration, stored } = basis;
  if (installed === undefined) {
    throw new InvalidChange(basis.unreadable ?? "no importer release is installed yet");
  }
  const selection = selectUnder(ctx, "primary", installed, configuration, basis);
  const plan = planAcquisition(selection, stored.approvals, policiesOf(stored));
  const { feeds, disabled } = plan.catalog;
  return new Map(
    [...feeds, ...disabled]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((feed): [string, FeedDetail] => {
        const decision = plan.decisions.get(feed.id);
        const blocked = selection.blocked.get(feed.id);
        const gap = plan.unprovided.get(feed.id);
        return [
          feed.id,
          {
            id: feed.id,
            name: feed.name,
            domain: feed.domain,
            product: feed.product,
            operator: feed.operator,
            ...(feed.country ? { country: feed.country } : {}),
            state: decision?.state ?? "unknown",
            selected: configuration.feeds.has(feed.id),
            role: configuration.feeds.get(feed.id)?.role ?? "primary",
            ...(blocked ? { blocked } : {}),
            ...(feed.disabled ? { disabled: feed.disabled.reason } : {}),
            own: configuration.local.has(feed.id),
            cadenceSec: scheduleOf(feed).cadenceSec,
            accounts: feedAccounts(feed),
            ...(gap ? { credentials: gap } : {}),
            ...(decision?.required ? { review: decision.required } : {}),
            ...(decision?.held ? { held: decision.held } : {}),
            ...(decision?.description ? { description: decision.description } : {}),
            ...(decision?.changes ? { changes: decision.changes } : {}),
          },
        ];
      }),
  );
}

/** Every feed the instance could select, and those it did. */
export const feedViews = (ctx: InstanceContext, basis: Basis): FeedView[] =>
  [...views(ctx, basis).values()].map(({ description: _, changes: __, ...view }) => view);

export async function feedDetail(
  ctx: InstanceContext,
  basis: Basis,
  id: string,
): Promise<FeedDetail | undefined> {
  const found = views(ctx, basis).get(id);
  if (found?.held === undefined) return found;
  return { ...found, kept: await retainedMaterial(ctx.sql, id) };
}
