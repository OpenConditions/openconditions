import type { FeedBlock, IngestRole } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { scheduleOf } from "../acquisition/execution.js";
import {
  currentPolicies,
  type FeedState,
  type HeldUse,
  planAcquisition,
} from "../acquisition/plan.js";
import type { ReviewChange, ReviewDescription } from "../acquisition/review.js";
import type { Approval } from "../acquisition/stored.js";
import { feedAccounts } from "../credentials/requirements.js";
import type { CredentialGap } from "../credentials/source.js";
import { factsOf } from "../domains.js";
import { type Basis, type InstanceContext, selectUnder } from "./basis.js";
import { type FeedSettings, InvalidChange } from "./configuration.js";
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
  /**
   * Moves on whenever its approval is given or ended, or its work stopped: what an
   * operator saw of it is out of date at another one.
   */
  version: string;
  role: IngestRole;
  blocked?: FeedBlock;
  /** Why the release keeps it switched off. */
  disabled?: string;
  /** Whether the instance defines it itself. */
  own: boolean;
  cadenceSec: number;
  /** `on_demand`: nothing polls it; a read asks for the area it needs. */
  accessMode: NonNullable<CatalogFeed["accessMode"]>;
  /** The provider accounts it goes by. */
  accounts: string[];
  /** What it has no credentials to go by for. */
  credentials?: CredentialGap;
  /** The review that approves it; absent where none can, or while a use is held back. */
  review?: string;
  /** What is held back of the material kept. */
  held?: HeldUse;
}

/** What an operator can choose of a feed: the bounds of its settings, as its publisher has them. */
interface FeedChoices {
  /** The parts that can be left out, by the name a selection gives them; none where it is one whole. */
  outputs: { name: string; title: string; needs: string[] }[];
  /** Each endpoint role and the shortest interval it may be asked at, in seconds. */
  endpoints: { role: string; minCadenceSec: number }[];
  /** The most requests a minute, where the publisher says. */
  maxPerMinute?: number;
  /** Whether its raw files are kept unless the operator says otherwise. */
  keepsRaw: boolean;
}

/** The same with what a review covers: the terms, what is asked, where and how, and as whom. */
export interface FeedDetail extends FeedView {
  choices?: FeedChoices;
  /** What is set for it now; absent for a feed that is not selected. */
  settings?: FeedSettings;
  description?: ReviewDescription;
  /** What changed since the last approval. */
  changes?: ReviewChange[];
  /** What is kept of a feed with a use held back. */
  kept?: RetainedMaterial;
}

/** See {@link FeedView.version}. */
export const feedVersion = (approval: Approval | undefined): string =>
  `${approval?.epoch ?? 0}.${approval?.generation ?? 0}`;

function views(ctx: InstanceContext, basis: Basis): Map<string, FeedDetail> {
  const { installed, configuration, stored } = basis;
  if (installed === undefined) {
    throw new InvalidChange(basis.unreadable ?? "no importer release is installed yet");
  }
  const selection = selectUnder(ctx, "primary", installed, configuration, basis);
  const plan = planAcquisition(
    selection,
    stored.approvals,
    currentPolicies(selection.catalog, stored),
  );
  const { feeds, disabled } = plan.catalog;
  return new Map(
    [...feeds, ...disabled]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((feed): [string, FeedDetail] => {
        const decision = plan.decisions.get(feed.id);
        const since = stored.policies.get(feed.id)?.since;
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
            version: feedVersion(stored.approvals.get(feed.id)),
            role: configuration.feeds.get(feed.id)?.role ?? "primary",
            ...(blocked ? { blocked } : {}),
            ...(feed.disabled ? { disabled: feed.disabled.reason } : {}),
            own: configuration.local.has(feed.id),
            cadenceSec: scheduleOf(feed).cadenceSec,
            accessMode: feed.accessMode ?? "bulk",
            accounts: feedAccounts(feed),
            ...(gap ? { credentials: gap } : {}),
            ...(decision?.required ? { review: decision.required } : {}),
            ...(decision?.held
              ? { held: { ...decision.held, ...(since ? { since: since.toISOString() } : {}) } }
              : {}),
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

function choicesOf(feed: CatalogFeed): FeedChoices {
  const { outputs, retention } = factsOf(feed);
  const perMinute = feed.requestLimits?.perMinute;
  return {
    outputs: Object.entries(outputs).map(([name, { title, needs = [] }]) => ({
      name,
      title,
      needs: [...needs],
    })),
    endpoints: Object.entries(feed.endpoints).map(([role, { cadenceSec }]) => ({
      role,
      minCadenceSec: cadenceSec,
    })),
    ...(perMinute === undefined ? {} : { maxPerMinute: perMinute }),
    keepsRaw: retention.raw !== "never" && feed.rawRetention !== "none",
  };
}

export async function feedDetail(
  ctx: InstanceContext,
  basis: Basis,
  id: string,
): Promise<FeedDetail | undefined> {
  const found = views(ctx, basis).get(id);
  if (found === undefined) return undefined;
  // As its publisher has it, before what the operator set.
  const definition = basis.installed?.catalog.feeds.find((feed) => feed.id === id);
  const settings = basis.configuration.feeds.get(id);
  return {
    ...found,
    ...(definition ? { choices: choicesOf(definition) } : {}),
    ...(settings ? { settings } : {}),
    ...(found.held ? { kept: await retainedMaterial(ctx.sql, id) } : {}),
  };
}
