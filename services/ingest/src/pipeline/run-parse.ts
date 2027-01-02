import { coreLog } from "@openconditions/core/server";
import {
  type Facts,
  type SlotDescriptor,
  type SnapshotInspection,
  slotFacts,
} from "@openconditions/importer-contract";
import {
  type BulletinMessage,
  type CatalogFeed,
  type FeedPayloads,
  type HeldPayload,
  heldBuffers,
  heldBytes,
} from "@openconditions/ingest-framework";
import { readerOf } from "../acquisition/execution.js";
import { spentBy } from "../authority/spent.js";
import { ImporterError } from "../importers/child-process.js";
import { type DecodeRequest, type DecodeResult, decode, importerOf } from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import type { WorkTurn } from "../importers/work-turn.js";
import { wholeOf } from "./completeness.js";
import { plainPayloads } from "./facts.js";
import { type MessageWindow, openWindow } from "./message-window.js";
import type { PollSteps } from "./poll-steps.js";
import { replayLayout } from "./replay-input.js";
import { acceptedWhole, confirmingRoles, listingRoles } from "./roles.js";
import { finishPoll, finishStatusPoll } from "./run-finish.js";
import {
  acceptedAnswer,
  dataRoles,
  liveRoles,
  type PollAttempt,
  type PollContext,
  pollTurn,
  type RoleState,
  type RunDeps,
  type RunResult,
  returnToAccepted,
} from "./run-types.js";

export interface ParseRolesInput {
  src: CatalogFeed;
  slot: SlotDescriptor;
  deps: RunDeps;
  importers: ImporterRunner;
  attempt: PollAttempt;
  steps: PollSteps;
  due: readonly string[];
  fetched: readonly string[];
  fresh: Record<string, readonly Buffer[]>;
  keptRoles?: RoleState;
  reference: NonNullable<DecodeRequest["reference"]>;
  facts: Facts;
  /** What the sweep ended is to be published again: everything held is decoded. */
  reread?: boolean;
  /** The roles of which a URL did not answer this poll. */
  stoodIn: ReadonlySet<string>;
  /** When the payloads were given that are of an earlier poll, by role and in their order. */
  answeredAt: NonNullable<DecodeRequest["answeredAt"]>;
  bulletin?: readonly BulletinMessage[];
  bulletinLacks?: string;
  /** The context of the poll's last stages, its payloads decoded by the reader of that digest. */
  buildPollContext: (decodedBy: string, window?: MessageWindow) => PollContext;
  failFetch: (err: unknown) => Promise<RunResult>;
  failParse: (err: unknown) => Promise<RunResult>;
}

/**
 * Decodes the latest payloads of a feed that is not streamed, its live states
 * alone or everything, and hands the drafts to the poll finisher. Both are one
 * {@link WorkTurn}: a poll's drafts are written before its place goes on.
 */
export async function parseAndFinishRoles(input: ParseRolesInput): Promise<RunResult> {
  const turn = pollTurn(input.src, input.deps, input.steps);
  try {
    return await parseAndFinish(input, turn);
  } finally {
    turn.end();
  }
}

async function parseAndFinish(input: ParseRolesInput, turn: WorkTurn): Promise<RunResult> {
  const {
    src,
    slot,
    deps,
    importers,
    attempt,
    steps,
    due,
    fetched,
    fresh,
    keptRoles,
    reference,
    facts,
    reread,
    stoodIn,
    answeredAt,
    bulletin,
    bulletinLacks,
    buildPollContext,
    failFetch,
    failParse,
  } = input;

  // A role's latest payloads: the held ones of a feed that keeps them (every
  // answer since its snapshot, for a role of changes), else this poll's.
  const latest = (roles: readonly string[]): Record<string, readonly HeldPayload[]> =>
    Object.fromEntries(
      roles.map((role) => [
        role,
        keptRoles?.payloads[role] ?? plainPayloads({ [role]: fresh[role] ?? [] })[role] ?? [],
      ]),
    );
  const live = liveRoles(src);
  const index = deps.roles?.statusIndex;
  // The whole lists of states, and whether this poll fetched each: a held one
  // was counted when it came, and says nothing new of what ended.
  const updates = slotFacts(slot).update.roles;
  const lists = live.filter((role) => updates[role] === "whole-states");
  const listed = lists.every((role) => fetched.includes(role));
  // Only live states came: the snapshot the index was built from stands, so
  // its readings are written without decoding it again. A replaced reader
  // decodes the snapshot anew first: it may place the same states otherwise.
  if (
    !reread &&
    fetched.length > 0 &&
    keptRoles !== undefined &&
    index !== undefined &&
    slot.modes.includes("status") &&
    due.every((role) => live.includes(role)) &&
    (await isCurrent(importers, src, index))
  ) {
    let decoded: DecodeResult;
    try {
      decoded = await decode(importers, {
        feed: src,
        mode: "status",
        facts,
        payloads: latest(fetched),
        answeredAt,
        statusIndex: index,
        turn,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
    } catch (err) {
      return failParse(err);
    }
    steps.lap("parse");
    const poll = buildPollContext(decoded.importer);
    const states =
      lists.length > 0 &&
      listed &&
      !lists.some((role) => stoodIn.has(role)) &&
      keptRoles.statusIndexWhole === true &&
      poll.statesComplete;
    const { incomplete } = poll;
    const acquired = { feed: src, incomplete, statesComplete: states };
    const statesComplete = wholeOf(slot, decoded.output, acquired).states;
    const { observations, observationRevisions, rejected = 0, unplaced } = decoded.output;
    return finishStatusPoll(
      poll,
      {
        observations,
        rejected,
        ...(observationRevisions ? { observationRevisions } : {}),
        ...(unplaced === undefined ? {} : { unplaced }),
      },
      statesComplete,
      decoded.skipped,
    );
  }

  const roles = dataRoles(src);
  const buffersOf = async (wanted: readonly string[]): Promise<FeedPayloads> =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(latest(wanted)).map(
          async ([role, held]) => [role, await heldBuffers(held)] as const,
        ),
      ),
    );
  let window: MessageWindow | undefined;
  let windowed: FeedPayloads | undefined;
  if (bulletin !== undefined && slot.messageWindow !== undefined) {
    const { role } = slot.messageWindow;
    try {
      window = await openWindow(
        deps.sql,
        src,
        slot.messageWindow,
        bulletin,
        attempt.at,
        attempt.id,
      );
      if (bulletinLacks !== undefined) window.lacks = bulletinLacks;
      windowed = { ...(await buffersOf(roles)), [role]: window.parseBodies };
    } catch (err) {
      return failFetch(err);
    }
  }
  let decodes = 0;
  const full = async (
    payloads: Record<string, readonly HeldPayload[]>,
    over: Pick<PollContext, "goOn" | "incomplete">,
  ): Promise<RunResult> => {
    const mine = ++decodes;
    let decoded: DecodeResult;
    try {
      decoded = await decode(importers, {
        feed: src,
        mode: "full",
        facts,
        payloads,
        answeredAt,
        reference,
        turn,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
    } catch (err) {
      // Payloads that cannot be read are a fetch that brought nothing usable.
      if (err instanceof ImporterError && err.stage === "input") return failFetch(err);
      // The index stands for the publication this decode was to replace; a poll
      // that fails leaves none, so the next one decodes in full again.
      if (deps.roles) delete deps.roles.statusIndex;
      if (keptRoles) giveUpUnreadable(slot, keptRoles);
      return failParse(err);
    }
    if (deps.roles) delete deps.roles.statusIndex;
    steps.lap("parse");
    const poll = buildPollContext(decoded.importer, window);
    if (!listed) poll.statesComplete = false;
    Object.assign(poll, over);
    const inspection: SnapshotInspection | undefined = decoded.inspection;
    if (inspection?.repeated !== undefined) {
      poll.incomplete ??= `${inspection.repeated} of its records came twice, so others may be missing`;
      poll.warning ??= poll.incomplete;
    }
    if (
      slot.kind === "situations" &&
      deps.raw &&
      poll.identity.payloadHashes &&
      !poll.incomplete &&
      !poll.warning &&
      !decoded.output.truncated &&
      !window &&
      Object.keys(reference).length === 0
    ) {
      const replay = await replayLayout(src, facts, fetched, payloads, poll.identity.payloadHashes);
      if (replay) poll.identity.replay = replay;
    }
    const { statusIndex } = decoded;
    const result = await finishPoll(poll, slot, decoded.output, {
      heldPayload: heldBytes(Object.values(payloads).flat()) > 0,
      skipped: decoded.skipped,
      ...(inspection ? { snapshotInspection: inspection } : {}),
    });
    // It went on by another decode, whose index stands.
    if (mine !== decodes) return result;
    // Without its whole lists, the decode may have built an index that lacks
    // what only they place or replace: the next poll decodes in full instead.
    if (keptRoles && live.length > 0 && listed && result.error === undefined && statusIndex) {
      keptRoles.statusIndex = { ...statusIndex, reader: readerOf(src, decoded.importer) };
      // An index of sites that may lack one would end the states of those it lacks.
      if (lists.length > 0) {
        keptRoles.statusIndexWhole = result.withheld === undefined && poll.incomplete === undefined;
      }
    }
    return result;
  };
  return full(windowed ? plainPayloads(windowed) : latest(roles), {
    goOn(why) {
      const { answered } = spentBy(attempt.permit);
      const register = listingRoles(src, answered);
      const states = confirmingRoles(src).filter((role) => answered.includes(role));
      if (
        keptRoles === undefined ||
        slot.kind !== "features" ||
        acceptedWhole(src) ||
        !states.some((role) => !register.includes(role)) ||
        register.some((role) => acceptedAnswer(keptRoles, role) === undefined)
      )
        return undefined;
      coreLog.warn(`[ingest] ${src.id}: ${why}; its states are read beside the register before it`);
      // Nothing came of its request, so it is asked for again soon.
      for (const role of register) {
        returnToAccepted(keptRoles, role);
        answered.splice(answered.indexOf(role), 1);
      }
      const incomplete = register.flatMap((role) => keptRoles.incomplete[role] ?? []);
      return full(
        latest(roles),
        incomplete.length > 0 ? { incomplete: incomplete.join("; ") } : {},
      );
    },
  });
}

/** How often a payload that cannot be decoded is tried before the last one that could takes its place. */
const DECODE_TRIES = 3;

/**
 * Counts a failed decode against the payloads nobody accepted yet. One that fails
 * again and again leaves for what its role was accepted with before, so a broken
 * register does not keep the live states beside it out until its next interval. A
 * role of changes and its snapshot are only ever right together, and stay.
 */
function giveUpUnreadable(slot: SlotDescriptor, roles: RoleState): void {
  const together = new Set(
    Object.entries(slot.roles).flatMap(([role, { accumulatesSince }]) =>
      accumulatesSince === undefined ? [] : [role, accumulatesSince],
    ),
  );
  for (const [role, waiting] of Object.entries(roles.unaccepted)) {
    const failures = waiting.failures + 1;
    roles.unaccepted[role] = { ...waiting, failures };
    if (failures >= DECODE_TRIES && waiting.before !== undefined && !together.has(role)) {
      returnToAccepted(roles, role);
    }
  }
}

/** Whether the feed is read now as it was when the index was built. */
async function isCurrent(
  importers: ImporterRunner,
  src: CatalogFeed,
  index: NonNullable<RoleState["statusIndex"]>,
): Promise<boolean> {
  try {
    return readerOf(src, await importerOf(importers, src)) === index.reader;
  } catch {
    return false;
  }
}
