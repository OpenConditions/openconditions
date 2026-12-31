import type { Facts, SlotDescriptor, SnapshotInspection } from "@openconditions/importer-contract";
import {
  type BulletinMessage,
  type CatalogFeed,
  type FeedPayloads,
  type HeldPayload,
  heldBuffers,
  heldBytes,
} from "@openconditions/ingest-framework";
import { ImporterError } from "../importers/child-process.js";
import {
  type Compiled,
  type DecodeRequest,
  type DecodeResult,
  decode,
} from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import { plainPayloads } from "./facts.js";
import { payloadBytes } from "./parse-gate.js";
import type { PollSteps } from "./poll-steps.js";
import { finishPoll, finishStatusPoll } from "./run-finish.js";
import {
  dataRoles,
  liveRoles,
  type PollAttempt,
  type PollContext,
  type RoleState,
  type RunDeps,
  type RunResult,
} from "./run-types.js";
import { type SmnWindow, smnMessages } from "./smn-messages.js";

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
  bulletin?: readonly BulletinMessage[];
  buildPollContext: (smnWindow?: SmnWindow) => PollContext;
  failFetch: (err: unknown) => Promise<RunResult>;
  failParse: (err: unknown) => Promise<RunResult>;
}

/**
 * Decodes the latest payloads of a feed that is not streamed, its live states
 * alone or everything, and hands the drafts to the poll finisher. A large
 * poll holds `parseGate` from its decode through its write.
 */
export async function parseAndFinishRoles(input: ParseRolesInput): Promise<RunResult> {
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
    bulletin,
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
  const bytesOf = (payloads: Readonly<Record<string, readonly HeldPayload[]>>) =>
    Object.values(payloads).reduce((sum, held) => sum + heldBytes(held), 0);

  const live = liveRoles(src);
  const index = deps.roles?.statusIndex;
  // The whole lists of states, and whether this poll fetched each: a held one
  // was counted when it came, and says nothing new of what ended.
  const lists = live.filter((role) => slot.roles[role]?.statesComplete === true);
  const listed = lists.every((role) => fetched.includes(role));
  // Only live states came: the snapshot the index was built from stands, so
  // its readings are written without decoding it again. A replaced reader
  // decodes the snapshot anew first: it may place the same states otherwise.
  if (
    keptRoles !== undefined &&
    index !== undefined &&
    slot.modes.includes("status") &&
    due.every((role) => live.includes(role)) &&
    (await isCurrent(importers, src, slot, index))
  ) {
    const statusAndFinish = async (): Promise<RunResult> => {
      steps.lap("gate");
      let decoded: DecodeResult;
      try {
        decoded = await decode(importers, {
          feed: src,
          mode: "status",
          facts,
          payloads: latest(fetched),
          statusIndex: index,
          ...(deps.signal ? { signal: deps.signal } : {}),
        });
      } catch (err) {
        return failParse(err);
      }
      steps.lap("parse");
      const poll = buildPollContext();
      // A warning is a failed role, or a list with answers missing.
      const statesComplete =
        lists.length > 0 &&
        listed &&
        keptRoles.statusIndexWhole === true &&
        poll.statesComplete &&
        poll.warning === undefined;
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
    };
    return deps.parseGate
      ? deps.parseGate.run(bytesOf(latest(fetched)), statusAndFinish, src.id)
      : statusAndFinish();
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
  let smnWindow: SmnWindow | undefined;
  let smnPayloads: FeedPayloads | undefined;
  if (bulletin !== undefined && slot.messageWindow !== undefined) {
    const { role } = slot.messageWindow;
    try {
      smnWindow = await smnMessages(
        deps.sql,
        src,
        slot.messageWindow,
        bulletin,
        attempt.at,
        attempt.id,
      );
      smnPayloads = { ...(await buffersOf(roles)), [role]: smnWindow.parseBodies };
    } catch (err) {
      return failFetch(err);
    }
  }
  const parseBytes = smnPayloads ? payloadBytes(smnPayloads) : bytesOf(latest(roles));

  const decodeAndFinish = async (): Promise<RunResult> => {
    deps.acquisitionCheck?.();
    steps.lap("gate");
    let decoded: DecodeResult;
    try {
      decoded = await decode(importers, {
        feed: src,
        mode: "full",
        facts,
        payloads: smnPayloads ? plainPayloads(smnPayloads) : latest(roles),
        reference,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
    } catch (err) {
      // Payloads that cannot be read are a fetch that brought nothing usable.
      if (err instanceof ImporterError && err.stage === "input") return failFetch(err);
      // The index stands for the publication this decode was to replace; a poll
      // that fails leaves none, so the next one decodes in full again.
      if (deps.roles) delete deps.roles.statusIndex;
      return failParse(err);
    }
    if (deps.roles) delete deps.roles.statusIndex;
    steps.lap("parse");
    const dwdStationPayloads =
      src.format === "dwd-cdc-10min"
        ? await buffersOf(roles.filter((role) => role.endsWith("_stations")))
        : undefined;
    const poll = buildPollContext(smnWindow);
    if (!listed) poll.statesComplete = false;
    const inspection: SnapshotInspection | undefined = decoded.inspection;
    const { statusIndex } = decoded;
    const result = await finishPoll(poll, slot, decoded.output, {
      heldPayload: parseBytes > 0,
      skipped: decoded.skipped,
      ...(inspection ? { snapshotInspection: inspection } : {}),
      ...(dwdStationPayloads ? { dwdStationPayloads } : {}),
    });
    // Without its whole lists, the decode may have built an index that lacks
    // what only they place or replace: the next poll decodes in full instead.
    if (keptRoles && live.length > 0 && listed && result.error === undefined && statusIndex) {
      keptRoles.statusIndex = statusIndex;
      if (lists.length > 0) keptRoles.statusIndexWhole = result.withheld === undefined;
    }
    return result;
  };

  // The drafts of a large payload stay on the heap until their write
  // commits, so the gate holds through the write, not just the decode.
  return deps.parseGate
    ? deps.parseGate.run(parseBytes, decodeAndFinish, src.id)
    : decodeAndFinish();
}

/** Whether the reader installed now is the one that built the index. */
async function isCurrent(
  importers: ImporterRunner,
  src: CatalogFeed,
  slot: SlotDescriptor,
  index: Compiled,
): Promise<boolean> {
  try {
    return (await importers.artifact(`${src.domain}/${slot.family}`)).digest === index.importer;
  } catch {
    return false;
  }
}
