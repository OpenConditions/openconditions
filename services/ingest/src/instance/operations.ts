import { coreLog, holdRestored, type SecretsKey } from "@openconditions/core/server";
import type { DataUse, LocalFeed } from "@openconditions/ingest-framework";
import { jcs, wellFormed } from "@openconditions/model";
import {
  advanceInstanceRevision,
  lockInstanceRevision,
  StaleRevisionError,
} from "@openconditions/storage";
import type { z } from "zod";
import { type Denial, denySources } from "../acquisition/deny.js";
import { knownCommit } from "../authority/known-commit.js";
import { closeAbandonedAttempts } from "../authority/permit.js";
import type { CapacityPreview } from "../capacity/estimate.js";
import type { Capacity } from "../capacity/limits.js";
import { type Bundle, readBundleFile } from "../releases/bundle.js";
import { downloadBundle } from "../releases/origin.js";
import { collectReleases } from "../releases/store.js";
import { verifiedOffers } from "../releases/trust.js";
import { type ExportedSetup, exportSetup, saveSetup } from "../setup/export.js";
import {
  liftErasure,
  type ResumeRequest,
  repeatErasures,
  resumeInstance,
} from "../setup/recovery.js";
import { type RekeyRequest, replaceKey } from "../setup/rekey.js";
import {
  migrateSetup,
  type RestoredSetup,
  type RestoreRequest,
  restoreSetup,
  type VerifiedSetup,
  verifySetup,
} from "../setup/restore.js";
import {
  type AccountStanding,
  accountStandings,
  beginLogin,
  type CredentialsChange,
  completeLogin,
  credentialsChangeSchema,
  type GrantImport,
  grantImportSchema,
  importGrant,
  type LoginAnswer,
  type LoginSnapshot,
  type LoginStart,
  loginAnswerSchema,
  revokeCredentials,
  setCredentials,
} from "./accounts.js";
import { type Acceptance, activate } from "./activate.js";
import { withCapacity } from "./admission.js";
import {
  type Basis,
  type InstanceContext,
  type ReleaseView,
  readBasis,
  resolveRelease,
  viewOf,
} from "./basis.js";
import {
  type Change,
  type ConfigurationFile,
  changed,
  changeSchema,
  changeTo,
  configurationFileSchema,
  InvalidChange,
  malformedAt,
  ownFeedId,
  plainChange,
  retainedFeed,
} from "./configuration.js";
import { readStandings, weighedFeeds } from "./consumers.js";
import {
  type Actor,
  changedNothing,
  checkRequest,
  claimRequest,
  type Decision,
  findDecision,
  findRequest,
  isInForce,
  pendingActivation,
  RequestConflict,
  readDecisions,
  recordDecision,
} from "./decisions.js";
import { exportOf } from "./export.js";
import { type FeedDetail, type FeedView, feedDetail, feedVersion, feedViews } from "./feeds.js";
import { type Intake, requireTrustRoot, takeBundle } from "./intake.js";
import { type Preset, presetOf } from "./presets.js";
import { type Prepared, type Preview, prepare } from "./preview.js";
import { withCoverage } from "./preview-coverage.js";
import { resealing, stillUnreadable } from "./reseal.js";
import { type InstanceStatus, readInstanceStatus } from "./status.js";

/** What an apply names: exactly what was previewed, and what is accepted with it. */
export interface ApplyRequest extends Actor, Acceptance {
  change: Change;
  /** The preview's revision and digest. */
  expected: { revision: number; digest: string };
}

/** Resolve aliases and configuration differences only on the first attempt.
 * The same inputs may produce another diff, or none, after a commit.
 */
interface DerivedApply extends Omit<ApplyRequest, "change"> {
  intent: { cli: readonly string[]; files: readonly string[] } | { api: unknown };
  resolve: () => Promise<Change>;
}

/** How often a pause is tried again when somebody else decides at the same time. */
const PAUSE_ATTEMPTS = 5;

/** An apply that was refused before anything was decided. */
export class StalePreview extends Error {}

/**
 * Every operation on the instance, each once: the command line calls it, and
 * so does whatever serves an administrator over the network. Each works on the
 * database alone and under the revision it read, so none needs the service to
 * run, and two at once never mix.
 */
export class InstanceOperations {
  constructor(private readonly ctx: InstanceContext) {}

  requestFingerprint(input: string): string {
    return this.ctx.secretsKey.fingerprint(
      input,
      `administration request for ${this.ctx.instanceId}`,
    );
  }

  claimRequest(name: string, fingerprint: string) {
    return claimRequest(this.ctx.sql, name, fingerprint);
  }

  status(): Promise<InstanceStatus> {
    return readInstanceStatus(this.ctx);
  }

  /**
   * Asks the publisher's fixed origin what it offers and takes that in: staged,
   * never installed. This is the only operation that leaves the host.
   */
  async check(who: Actor, signal?: AbortSignal): Promise<Intake> {
    if (who.request && (await this.requested(who.request))) throw new RequestConflict();
    await requireTrustRoot(this.ctx);
    return takeBundle(this.ctx, await downloadBundle(this.ctx.env, signal ? { signal } : {}), who);
  }

  /** Takes in a bundle that came as a file. */
  async import(bundle: string | Bundle, who: Actor, signal?: AbortSignal): Promise<Intake> {
    if (who.request && (await this.requested(who.request))) throw new RequestConflict();
    const opened = typeof bundle === "string" ? await readBundleFile(bundle, signal) : bundle;
    return takeBundle(this.ctx, opened, who);
  }

  /**
   * What a change would come to, and what the instance would then take to run. It
   * writes nothing and contacts nobody.
   */
  async preview(change: Change): Promise<Preview> {
    const { prepared } = await this.#prepare(parsed(change));
    const preview = await withCapacity(this.ctx, prepared);
    return withCoverage(this.ctx.sql, prepared, preview);
  }

  /** The change that brings about what a configuration file says. */
  async changeOf(file: ConfigurationFile): Promise<Change> {
    const { configuration } = await readBasis(this.ctx);
    return changeTo(configuration, checked(configurationFileSchema, file));
  }

  /** The id a feed definition of one's own goes by; throws when it is malformed. */
  localId(feed: LocalFeed): string {
    return ownFeedId(feed);
  }

  /**
   * Has feeds stand still under the approval they have, whatever else is decided
   * meanwhile: it only takes away, so nothing anybody saw before has to hold. It
   * reviews nothing anew and takes no preview; it is refused like any change where it is one to
   * something else.
   */
  async pause(ids: readonly string[], who: Actor): Promise<Decision> {
    for (let left = PAUSE_ATTEMPTS; ; left -= 1) {
      try {
        return await this.#setPaused(ids, true, who);
      } catch (err) {
        const stale = err instanceof StalePreview || err instanceof StaleRevisionError;
        if (!stale || left <= 1) throw err;
      }
    }
  }

  /**
   * Has paused feeds go on. That gives something back, so each must name the
   * {@link FeedView.version} it was seen at: one that was paused again meanwhile,
   * or otherwise decided about, stays as it is, and {@link StalePreview} is thrown.
   */
  async resumeFeeds(
    feeds: readonly { id: string; version: string }[],
    who: Actor,
  ): Promise<Decision> {
    const seen = new Map(feeds.map(({ id, version }) => [id, version]));
    if (!seen.size || seen.size !== feeds.length)
      throw new InvalidChange("name each feed once with the version you saw");
    return this.#setPaused(
      feeds.map(({ id }) => id),
      false,
      who,
      seen,
    );
  }

  async #setPaused(
    ids: readonly string[],
    paused: boolean,
    who: Actor,
    seen: ReadonlyMap<string, string> = new Map(),
  ): Promise<Decision> {
    const { configuration, stored, revision } = await readBasis(this.ctx);
    const strange = ids.filter((id) => !configuration.feeds.has(id));
    if (strange.length > 0) {
      throw new InvalidChange(`${strange.join(", ")}: not selected, so there is nothing to pause`);
    }
    const moved = [...seen].filter(
      ([id, version]) => feedVersion(stored.approvals.get(id)) !== version,
    );
    if (moved.length > 0) {
      throw new StalePreview(
        `${moved.map(([id]) => id).join(", ")}: decided about meanwhile, look at it again`,
      );
    }
    const change: Change = {
      feeds: Object.fromEntries(ids.map((id) => [id, { paused, approve: false as const }])),
    };
    const { digest } = await this.preview(change);
    // What was seen was compared at this revision: the apply is refused at any other.
    return this.apply({ ...who, change, expected: { revision: revision.revision, digest } });
  }

  /** The change that goes back to the release before the installed one. */
  async rollback(): Promise<Change> {
    const { configuration } = await readBasis(this.ctx);
    const { previousRelease } = configuration;
    if (previousRelease === null) {
      throw new InvalidChange(
        "no release was installed before this one: there is nothing to go back to",
      );
    }
    return { release: { digest: previousRelease, downgrade: true } };
  }

  async #prepare(
    change: Change,
    accepted?: ReadonlySet<string>,
  ): Promise<{ basis: Basis; prepared: Prepared; preview: Preview }> {
    // When restrictions are already in force we compare with the original
    // inventory at commit. A new count would no longer be the one reviewed.
    const read = await readBasis(this.ctx, accepted ? undefined : retainedFeed(change));
    const basis = { ...read, standings: await standingsFor(this.ctx.sql, read, change) };
    const target = await this.#target(basis, change);
    const offers =
      target.release.digest === basis.configuration.release
        ? undefined
        : await verifiedOffers(this.ctx.env, basis.trust, target.release.voucher);
    const prepared = prepare(this.ctx, basis, change, target, {
      ...(offers ? { offers } : {}),
      ...(accepted ? { accepted } : {}),
    });
    return { basis, prepared, preview: prepared.preview };
  }

  /** The release a change installs with the feeds it defines: the installed one where it names none. */
  async #target(basis: Basis, change: Change): Promise<ReleaseView> {
    const digest = change.release?.digest ?? basis.configuration.release;
    if (digest === null) {
      throw new InvalidChange("no release is installed: start the primary once, or name a release");
    }
    const { local } = changed(basis.configuration, change);
    const installed = basis.installed?.release;
    const release =
      installed?.digest === digest ? installed : await resolveRelease(this.ctx, digest);
    return viewOf(release, { local });
  }

  /**
   * Applies what was previewed. What it takes away is committed first and stays.
   * Then the readers it brings are tried here and by every process at work, and
   * only then the rest is committed at once. Asked again with the same preview it
   * returns the decision already made where anything of that is in force, so a caller
   * that lost the answer repeats the request. Throws {@link StalePreview}, with
   * nothing done, when the instance or what the change comes to is not what was
   * previewed.
   */
  async apply(request: ApplyRequest | DerivedApply): Promise<Decision> {
    const { sql } = this.ctx;
    const { digest, revision } = request.expected;
    const input = [
      "apply",
      request.actor,
      request.reason,
      request.request ?? null,
      revision,
      digest,
      "intent" in request ? request.intent : request.change,
      request.code ?? null,
      request.uncertainCost ?? false,
      request.credentialHosts ?? null,
    ];
    if (wellFormed(input) !== input) throw new InvalidChange("expected valid Unicode");
    const binding = this.requestFingerprint(jcs(input));
    const earlier = await findDecision(sql, digest);
    // One that changed nothing moved no revision either: the same may be asked again, by anybody.
    if (earlier && isInForce(earlier) && !changedNothing(earlier)) {
      if (pendingActivation(earlier)) throw new RequestConflict();
      await checkRequest(sql, digest, binding);
      return earlier;
    }

    const change = parsed("intent" in request ? await request.resolve() : request.change);
    const first = await this.#prepare(change);
    // Only previews with a cost warning have a second, cost-bound digest. A plain
    // restriction can still proceed without waiting for measurements.
    if (
      first.preview.revision !== revision ||
      (first.preview.digest !== digest &&
        (await withCapacity(this.ctx, first.prepared)).digest !== digest)
    ) {
      throw new StalePreview(
        first.preview.revision === revision
          ? "the change comes to something else than what was previewed: preview it again"
          : `the instance is at revision ${first.preview.revision}, not ${revision}: preview the change again`,
      );
    }
    const record = {
      actor: request.actor,
      reason: request.reason,
      request: request.request,
      action: actionOf(change),
      baseRevision: revision,
      preview: digest,
      binding,
      review: reviewOfChange(first.preview),
    };
    const activated = await activate(this.ctx, {
      ...first,
      record,
      accepts: {
        code: request.code,
        uncertainCost: request.uncertainCost,
        credentialHosts: request.credentialHosts,
      },
      again: (accepted) => this.#prepare(change, accepted),
    });
    if ("blockers" in activated) {
      const { blockers, restricted } = activated;
      if (restricted !== undefined) return restricted;
      const result = { blockers, restricted: first.preview.restricts };
      return recordDecision(sql, { ...record, outcome: "refused", result });
    }
    const { decision } = activated;
    if (decision === undefined) {
      const { binding: _, ...nothing } = record;
      return recordDecision(sql, {
        ...nothing,
        outcome: "committed",
        result: { unchanged: true },
      });
    }
    // The decision is a fact from here on, whatever becomes of what it leaves to tidy up.
    await this.#collect().catch((err: unknown) =>
      coreLog.warn("[instance] could not drop the releases nobody needs any more:", err),
    );
    return decision;
  }

  /** The last decisions, the newest first. */
  decisions(limit?: number): Promise<Decision[]> {
    return readDecisions(this.ctx.sql, limit);
  }

  /** Every feed of the installed release and of the instance's own, and how each stands. */
  async feeds(): Promise<FeedView[]> {
    return feedViews(this.ctx, await readBasis(this.ctx));
  }

  /** One of them with the terms and the scope its review covers; undefined for an unknown one. */
  async feed(id: string): Promise<FeedDetail | undefined> {
    return feedDetail(this.ctx, await readBasis(this.ctx), id);
  }

  /** The provider accounts the installed release needs, with what is held for each and never a value. */
  async accounts(): Promise<AccountStanding[]> {
    return accountStandings(this.ctx, await readBasis(this.ctx));
  }

  /** Replaces the credentials of one account whole; see {@link CredentialsChange}. */
  async setCredentials(given: CredentialsChange & Actor): Promise<Decision> {
    const [who, change] = apart(given);
    return setCredentials(this.ctx, checked(credentialsChangeSchema, change), who);
  }

  /** Takes an account's credentials and login away at once, like a denial: nothing else has to work for it. */
  revokeCredentials({ account, ...who }: { account: string } & Actor): Promise<Decision> {
    return revokeCredentials(this.ctx, account, who);
  }

  /** Where an operator logs in to an account; nothing is stored or sent by it. */
  beginLogin(account: string): Promise<LoginStart> {
    return beginLogin(this.ctx, account);
  }

  async completeLogin(given: LoginAnswer & Actor): Promise<Decision> {
    const [who, answer] = apart(given);
    return completeLogin(this.ctx, checked(loginAnswerSchema, answer), who);
  }

  async importGrant(given: GrantImport & Actor, pending?: LoginSnapshot): Promise<Decision> {
    const [who, grant] = apart(given);
    return importGrant(this.ctx, checked(grantImportSchema, grant), who, pending);
  }

  /** Settle an interrupted activation. The original owner can no longer commit over it. */
  async interrupt({ digest, revision }: ApplyRequest["expected"], who: Actor): Promise<Decision> {
    return knownCommit(this.ctx.sql, async (tx) => {
      const prior = await findDecision(tx, digest);
      if (!prior || prior.baseRevision !== revision || !pendingActivation(prior))
        throw new RequestConflict();
      const result = prior.result as { blockers: { code: string }[] };
      const blockers = result.blockers.map((blocker) =>
        blocker.code === "undecided"
          ? {
              code: "preflight",
              message: "An operator ended this activation. The restrictions remain in force.",
              remedy: "Preview the remaining change again.",
            }
          : blocker,
      );
      const interruption = { actor: who.actor, reason: who.reason, at: new Date().toISOString() };
      return recordDecision(tx, { ...prior, result: { ...result, blockers, interruption } }, prior);
    });
  }

  /** What became of a preview that was applied, for whoever did not get the answer. */
  decision(preview: string): Promise<Decision | undefined> {
    return findDecision(this.ctx.sql, preview);
  }

  /** What an attempt came to, by the name its caller gave it; see {@link Actor.request}. */
  requested(request: string): Promise<Decision | undefined> {
    return findRequest(this.ctx.sql, request);
  }

  /** The name stays reserved even if the original listener never recorded a decision. */
  async requestClaimed(request: string): Promise<boolean> {
    const [claim] = await this.ctx.sql`
      SELECT 1 FROM conditions.instance_request WHERE name = ${request}`;
    return !!claim;
  }

  /**
   * Takes uses from sources and ends their approval, at once and against no
   * revision: no catalogue is read, no reader started and no process asked.
   */
  deny(request: { ids: readonly string[]; uses: readonly DataUse[] } & Actor): Promise<Denial> {
    return denySources(this.ctx.sql, this.ctx.instanceId, request);
  }

  /**
   * Makes what is installed whole again: seals a release anew where its row is
   * not believed and the image or its publisher's signatures vouch for it,
   * stores again what the image has of its content, closes what processes that
   * are gone left open, and has every role take the installed release up again. It
   * changes no approval. Where the installed release cannot be read even so,
   * the answer says why.
   */
  async repair(who: Actor): Promise<Decision> {
    const { sql } = this.ctx;
    const closed = await closeAbandonedAttempts(sql);
    const reseal = await resealing(this.ctx);
    const decision = await knownCommit(sql, async (tx) => {
      const { revision } = await lockInstanceRevision(tx);
      const resealed = (await reseal(tx)).length > 0;
      const advanced = await advanceInstanceRevision(tx);
      return recordDecision(tx, {
        ...who,
        action: "repair",
        baseRevision: revision,
        revision: advanced,
        outcome: "committed",
        review: {},
        result: { resealed, closedAttempts: closed },
      });
    });
    const unreadable = await stillUnreadable(this.ctx);
    return unreadable === undefined
      ? decision
      : { ...decision, result: { ...(decision.result as object), unreadable } };
  }

  /** The configuration as a file another instance, or this one later, can be given. */
  async export(): Promise<ConfigurationFile> {
    return exportOf(this.ctx.instanceId, await readBasis(this.ctx));
  }

  /** What everything selected now takes to run; null while no feed is approved. */
  async costs(): Promise<{ capacity: CapacityPreview | null }> {
    const { capacity } = await this.preview({});
    return { capacity: capacity ?? null };
  }

  /** The configuration with the choices of one kind of installation, as a file to edit and preview. */
  async preset(kind: Preset, area?: Capacity["area"]): Promise<ConfigurationFile> {
    const basis = await readBasis(this.ctx);
    return presetOf(kind, exportOf(this.ctx.instanceId, basis), basis, area);
  }

  /** What the instance was set up as, sealed in one file under a key that is kept apart. */
  exportSetup(recoveryKey: SecretsKey): Promise<ExportedSetup> {
    return exportSetup(this.ctx, recoveryKey);
  }

  saveSetup(recoveryKey: SecretsKey, path: string, who: Actor) {
    return saveSetup(this.ctx, recoveryKey, path, who);
  }

  /** Opens such a file and says whether it could be restored here; it writes nothing. */
  verifySetup(recoveryKey: SecretsKey, file: Uint8Array): Promise<VerifiedSetup> {
    return verifySetup(this.ctx, recoveryKey, file);
  }

  /** A stopped upgrade owns the only connection to the installed schema. */
  migrateSetup({
    actor,
    reason,
    ...request
  }: Pick<RestoreRequest, "databaseUrl" | "file" | "recoveryKey"> & Actor) {
    return migrateSetup(this.ctx, request, { actor, reason });
  }

  /** Restores one into an empty database, which is held from then on until it is resumed. */
  restoreSetup({ actor, reason, ...request }: RestoreRequest & Actor): Promise<RestoredSetup> {
    return restoreSetup(this.ctx, request, { actor, reason });
  }

  /** Holds an instance whose database was restored from a backup, and says what it waits for. */
  hold(restored: { backup?: string; takenAt?: Date }): Promise<string | undefined> {
    return holdRestored(this.ctx.sql, restored);
  }

  /** Gives an instance whose secrets key is lost the one its deployment has now. */
  replaceKey(request: RekeyRequest): Promise<Decision> {
    return replaceKey(this.ctx, request);
  }

  /** Keeps out records that were erased after the export, by their ids. */
  repeatErasures(ids: readonly string[], who: Actor): Promise<Decision> {
    return repeatErasures(this.ctx, ids, who);
  }

  /** Lets a record come back that was erased; undefined where no erasure of it stands. */
  liftErasure(id: string, who: Actor): Promise<Decision | undefined> {
    return liftErasure(this.ctx, id, who);
  }

  /** Has a restored instance go on. */
  resume(request: ResumeRequest): Promise<Decision> {
    return resumeInstance(this.ctx, request);
  }

  /** Drops the releases nobody needs any more. */
  async #collect(): Promise<void> {
    await this.ctx.sql.begin(async (tx) => {
      await lockInstanceRevision(tx);
      await collectReleases(tx);
    });
  }
}

/** What a decision on `change` has to know of the feeds it touches. */
const standingsFor = (sql: InstanceContext["sql"], basis: Basis, change: Change) =>
  readStandings(
    sql,
    weighedFeeds(changed(basis.configuration, change), Object.keys(change.feeds ?? {})),
  );

/** A change as it may come from outside: anything unknown in it refuses it whole. */
const parsed = (change: Change): Change => plainChange(checked(changeSchema, change));

/** What came from outside, as its schema has it. The refusal names where it is wrong, and no value of it. */
function checked<T>(schema: z.ZodType<T>, given: unknown): T {
  const read = schema.safeParse(given);
  if (read.success) return read.data;
  throw new InvalidChange(`the request is malformed: ${malformedAt(read.error)}`);
}

/** Who asks, apart from what is asked for. */
function apart<T extends Actor>({
  actor,
  reason,
  request,
  ...asked
}: T): [Actor, Omit<T, keyof Actor>] {
  return [{ actor, reason, request }, asked];
}

/** What an audit record calls a change. */
function actionOf(change: Change): string {
  if (change.release?.digest !== undefined) {
    return change.release.downgrade ? "rollback" : "update";
  }
  return change.release !== undefined ? "pin" : "configure";
}

/** What the audit record keeps of a preview: what was decided on, not every term that was read. */
const reviewOfChange = ({ change, release, feeds }: Preview) => ({
  change,
  ...(release ? { release } : {}),
  feeds: feeds.map(({ id, actions, role, review, held, retained }) => ({
    id,
    actions,
    role,
    ...(review ? { review } : {}),
    ...(retained ? { held, retained } : {}),
  })),
});
