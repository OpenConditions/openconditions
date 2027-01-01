import { holdRestored, type SecretsKey } from "@openconditions/core/server";
import type { DataUse, LocalFeed } from "@openconditions/ingest-framework";
import {
  advanceInstanceRevision,
  lockInstanceRevision,
  StaleRevisionError,
} from "@openconditions/storage";
import type { z } from "zod";
import { type Denial, denySources } from "../acquisition/deny.js";
import { closeAbandonedAttempts } from "../authority/permit.js";
import type { CapacityPreview } from "../capacity/estimate.js";
import type { Capacity } from "../capacity/limits.js";
import { type Bundle, readBundleFile } from "../releases/bundle.js";
import { downloadBundle } from "../releases/origin.js";
import { collectReleases, storeRelease } from "../releases/store.js";
import { listedReleases } from "../releases/trust.js";
import { type ExportedSetup, exportSetup } from "../setup/export.js";
import { type ResumeRequest, repeatErasures, resumeInstance } from "../setup/recovery.js";
import {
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
  type LoginStart,
  loginAnswerSchema,
  revokeCredentials,
  setCredentials,
} from "./accounts.js";
import { withCapacity } from "./admission.js";
import {
  type Basis,
  type InstanceContext,
  type ReleaseView,
  readBasis,
  resolveRelease,
  viewOf,
} from "./basis.js";
import { commitPrepared, commitRestrictions } from "./commit.js";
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
} from "./configuration.js";
import { readStandings } from "./consumers.js";
import {
  type Actor,
  type Decision,
  findDecision,
  findRequest,
  isInForce,
  readDecisions,
  recordDecision,
} from "./decisions.js";
import { exportOf } from "./export.js";
import { type FeedDetail, type FeedView, feedDetail, feedVersion, feedViews } from "./feeds.js";
import { type Intake, requireTrustRoot, takeBundle } from "./intake.js";
import { preflightRoles, tryRelease } from "./preflight.js";
import { type Preset, presetOf } from "./presets.js";
import { type Blocker, type Prepared, type Preview, prepare } from "./preview.js";
import { type InstanceStatus, readInstanceStatus } from "./status.js";

/** What an apply names: exactly what was previewed, and the code that is accepted with it. */
export interface ApplyRequest extends Actor {
  change: Change;
  /** The preview's revision and digest. */
  expected: { revision: number; digest: string };
  /**
   * Accepts readers that come from outside the image: whose, and each by its digest.
   * A release that brings any is refused without all of them.
   */
  code?: { publisher: string; digests: readonly string[] };
}

/** How often a pause is tried again when somebody else decides at the same time. */
const PAUSE_ATTEMPTS = 5;

/** An apply that was refused before anything was decided. */
export class StalePreview extends Error {}

/** Stands in the record of what was taken away while the rest of its change is being tried. */
const UNDECIDED: Blocker = {
  code: "undecided",
  message: "the rest of it was not decided: it was being tried, or whoever asked for it stopped",
  remedy: "look again in a minute, then preview the change again",
};

/**
 * Every operation on the instance, each once: the command line calls it, and
 * so does whatever serves an administrator over the network. Each works on the
 * database alone and under the revision it read, so none needs the service to
 * run, and two at once never mix.
 */
export class InstanceOperations {
  constructor(private readonly ctx: InstanceContext) {}

  status(): Promise<InstanceStatus> {
    return readInstanceStatus(this.ctx);
  }

  /**
   * Asks the publisher's fixed origin what it offers and takes that in: staged,
   * never installed. This is the only operation that leaves the host.
   */
  async check(who: Actor): Promise<Intake> {
    await requireTrustRoot(this.ctx);
    return takeBundle(this.ctx, await downloadBundle(this.ctx.env), who);
  }

  /** Takes in a bundle that came as a file. */
  async import(bundle: string | Bundle, who: Actor): Promise<Intake> {
    const opened = typeof bundle === "string" ? await readBundleFile(bundle) : bundle;
    return takeBundle(this.ctx, opened, who);
  }

  /**
   * What a change would come to, and what the instance would then take to run. It
   * writes nothing and contacts nobody.
   */
  async preview(change: Change): Promise<Preview> {
    const { prepared } = await this.#prepare(parsed(change));
    return withCapacity(this.ctx, prepared);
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
   * Has paused feeds go on. That gives something back, so each may name the
   * {@link FeedView.version} it was seen at: one that was paused again meanwhile,
   * or otherwise decided about, stays as it is, and {@link StalePreview} is thrown.
   */
  resumeFeeds(feeds: readonly { id: string; version?: string }[], who: Actor): Promise<Decision> {
    const seen = new Map(
      feeds.flatMap(({ id, version }) => (version === undefined ? [] : [[id, version] as const])),
    );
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
    const read = await readBasis(this.ctx);
    const basis = { ...read, standings: await standingsFor(this.ctx.sql, read, change) };
    const target = await this.#target(basis, change);
    const offers = new Map(
      listedReleases(basis.trust).map(({ sequence, digest }) => [sequence, { digest, bytes: 0 }]),
    );
    const prepared = prepare(this.ctx, basis, change, target, {
      offers,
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
  async apply(request: ApplyRequest): Promise<Decision> {
    const { sql } = this.ctx;
    const change = parsed(request.change);
    const { digest, revision } = request.expected;
    const earlier = await this.made(digest);
    if (earlier !== undefined) return earlier;

    const first = await this.#prepare(change);
    if (first.preview.revision !== revision || first.preview.digest !== digest) {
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
      review: reviewOfChange(first.preview),
    };
    const failed = (blockers: readonly Blocker[]) => ({
      blockers,
      restricted: first.preview.restricts,
    });
    const restricted = await commitRestrictions(sql, first.basis, first.prepared, {
      ...record,
      result: failed([UNDECIDED]),
    });
    const refuse = (blockers: readonly Blocker[]) =>
      recordDecision(
        sql,
        { ...(restricted ?? { ...record, outcome: "refused" }), result: failed(blockers) },
        restricted,
      );

    const missing = unapprovedCode(first.preview, request.code);
    const { blockers } = await withCapacity(this.ctx, first.prepared);
    if (blockers.length + missing.length > 0) return refuse([...blockers, ...missing]);
    try {
      const preflight = await this.#preflight(first.preview, first.prepared);
      if (preflight.blockers.length > 0) return await refuse(preflight.blockers);
      // What was taken away moved the instance on by itself, and by nothing else.
      const { basis, prepared } =
        restricted === undefined ? first : await this.#prepare(change, first.prepared.accepted);
      if (basis.revision.revision !== (restricted?.revision ?? revision)) {
        throw new StalePreview("the instance changed while the change was being tried");
      }
      const result = {
        waiting: preflight.waiting,
        restricted: first.preview.restricts,
        ...(request.code ? { code: request.code } : {}),
      };
      const committed = await commitPrepared(
        this.ctx,
        basis,
        prepared,
        { ...record, result },
        restricted,
      );
      if (committed === undefined) {
        const outcome = "committed" as const;
        return await recordDecision(sql, { ...record, outcome, result: { unchanged: true } });
      }
      await this.#collect();
      return committed;
    } catch (err) {
      // Whoever decided in between goes first. What was taken away above stays taken away.
      return refuse([
        {
          code: "preflight",
          message: err instanceof Error ? err.message : String(err),
          remedy: "preview the change again",
        },
      ]);
    }
  }

  /** Tries the readers a change brings: here first, then in every process that would run them. */
  async #preflight(
    { digest, preflight: families }: Preview,
    { target }: Prepared,
  ): Promise<{ blockers: Blocker[]; waiting: readonly string[] }> {
    const every = [...new Set([...families.primary, ...families.heavy])].sort();
    if (every.length === 0) return { blockers: [], waiting: [] };
    const { release } = target;
    const own = await tryRelease(this.ctx.importers, release, every);
    if (own !== undefined) {
      return {
        blockers: [
          {
            code: "preflight",
            message: own,
            remedy: "install another release, or pause the feeds that need this importer",
          },
        ],
        waiting: [],
      };
    }
    const held = await this.#hold(target);
    const { problems, waiting } = await preflightRoles(
      this.ctx.sql,
      { id: digest, release: held, families },
      this.ctx.preflightMs,
    );
    return {
      blockers: problems.map(({ role, problem }) => ({
        code: "preflight",
        message: `the ${role} process cannot take it up: ${problem}`,
        remedy: `pause the feeds the ${role} process polls with these importers, or stop that process`,
      })),
      waiting,
    };
  }

  /** Stores a release other processes are to try, where only the image of this one has it. */
  async #hold({ release }: ReleaseView): Promise<string> {
    await this.ctx.sql.begin(async (tx) => {
      await lockInstanceRevision(tx);
      const [held] = await tx`
        SELECT 1 FROM conditions.importer_release WHERE digest = ${release.digest}`;
      if (held === undefined) {
        await storeRelease(tx, this.ctx.secretsKey, release, release.voucher, false);
      }
    });
    return release.digest;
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

  async importGrant(given: GrantImport & Actor): Promise<Decision> {
    const [who, grant] = apart(given);
    return importGrant(this.ctx, checked(grantImportSchema, grant), who);
  }

  /** What a preview that was applied is answered with from then on; undefined while it may be applied. */
  async made(preview: string): Promise<Decision | undefined> {
    const decision = await findDecision(this.ctx.sql, preview);
    return decision && isInForce(decision) ? decision : undefined;
  }

  /** What became of a preview that was applied, for whoever did not get the answer. */
  decision(preview: string): Promise<Decision | undefined> {
    return findDecision(this.ctx.sql, preview);
  }

  /** What an attempt came to, by the name its caller gave it; see {@link Actor.request}. */
  requested(request: string): Promise<Decision | undefined> {
    return findRequest(this.ctx.sql, request);
  }

  /**
   * Takes uses from sources and ends their approval, at once and against no
   * revision: no catalogue is read, no reader started and no process asked.
   */
  deny(request: { ids: readonly string[]; uses: readonly DataUse[] } & Actor): Promise<Denial> {
    return denySources(this.ctx.sql, this.ctx.instanceId, request);
  }

  /**
   * Makes what is installed whole again: seals the image's release anew where
   * its row is not believed, stores again what the image has of its content,
   * closes what processes that are gone left open, and has every role take the
   * installed release up again. It changes no approval.
   */
  async repair(who: Actor): Promise<Decision> {
    const { sql, image, secretsKey } = this.ctx;
    const closed = await closeAbandonedAttempts(sql);
    return sql.begin(async (tx) => {
      const { revision } = await lockInstanceRevision(tx);
      const [state] = await tx<{ release: string | null }[]>`
        SELECT release FROM conditions.instance_state`;
      const resealed = state?.release === image.digest;
      if (resealed) await storeRelease(tx, secretsKey, image, { origin: "image" }, false);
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
    }) as Promise<Decision>;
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
  exportSetup(recoveryKey: SecretsKey, who: Actor): Promise<ExportedSetup> {
    return exportSetup(this.ctx, recoveryKey, who);
  }

  /** Opens such a file and says whether it could be restored here; it writes nothing. */
  verifySetup(recoveryKey: SecretsKey, file: Uint8Array): Promise<VerifiedSetup> {
    return verifySetup(this.ctx, recoveryKey, file);
  }

  /** Restores one into an empty database, which is held from then on until it is resumed. */
  restoreSetup({ actor, reason, ...request }: RestoreRequest & Actor): Promise<RestoredSetup> {
    return restoreSetup(this.ctx, request, { actor, reason });
  }

  /** Holds an instance whose database was restored from a backup, and says what it waits for. */
  hold(restored: { backup?: string; takenAt?: Date }): Promise<string | undefined> {
    return holdRestored(this.ctx.sql, restored);
  }

  /** Keeps out records that were erased after the export, by their ids. */
  repeatErasures(ids: readonly string[], who: Actor): Promise<Decision> {
    return repeatErasures(this.ctx, ids, who);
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
  readStandings(sql, changed(basis.configuration, change), Object.keys(change.feeds ?? {}));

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
  feeds: feeds.map(({ id, actions, role, review }) => ({
    id,
    actions,
    role,
    ...(review ? { review } : {}),
  })),
});

/** The readers from outside the image that a request does not accept by publisher and digest. */
function unapprovedCode({ release }: Preview, accepted: ApplyRequest["code"]): Blocker[] {
  if (release === undefined || release.code.length === 0) return [];
  const { publisher = "" } = release.to;
  const digests = new Set(accepted?.publisher === publisher ? accepted.digests : []);
  const open = release.code.filter(({ digest }) => !digests.has(digest));
  return open.length === 0
    ? []
    : [
        {
          code: "code_approval",
          message: `it brings importers of ${publisher} from outside the image: ${open
            .map(({ family, digest }) => `${family} ${digest.slice(0, 12)}`)
            .join(", ")}`,
          remedy: "approve the publisher and each digest the preview names",
        },
      ];
}
