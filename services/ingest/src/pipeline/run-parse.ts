import type {
  CatalogFeed,
  FeedFormat,
  FeedPayloads,
  ParseContext,
  ParseOutput,
  SkipReason,
  StatusOutput,
} from "@openconditions/ingest-framework";
import {
  drainSkipped,
  heldBuffers,
  heldBytes,
  recordSkipped,
} from "@openconditions/ingest-framework";
import { payloadBytes } from "./parse-gate.js";
import { type ParseProcess, ParseProcessError } from "./parse-process.js";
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
import { inspectSnapshotCompleteness, type SnapshotInspection } from "./snapshot-inspection.js";

export interface ParseRolesInput {
  src: CatalogFeed;
  format: FeedFormat;
  deps: RunDeps;
  attempt: PollAttempt;
  steps: PollSteps;
  due: readonly string[];
  fetched: readonly string[];
  fresh: Record<string, readonly Buffer[]>;
  keptRoles?: RoleState;
  reference: Record<string, unknown>;
  ctx: ParseContext;
  smnRetrieval?: Parameters<typeof smnMessages>[5];
  buildPollContext: (smnWindow?: SmnWindow) => PollContext;
  failFetch: (err: unknown) => Promise<RunResult>;
  failParse: (err: unknown) => Promise<RunResult>;
}

/**
 * Parses the latest payloads for a non-streaming feed (either live status only,
 * off-thread via `ParseProcess`, or inline) under `parseGate`, then hands the
 * drafts to the poll finisher.
 */
export async function parseAndFinishRoles(input: ParseRolesInput): Promise<RunResult> {
  const {
    src,
    format,
    deps,
    attempt,
    steps,
    due,
    fetched,
    fresh,
    keptRoles,
    reference,
    ctx,
    smnRetrieval,
    buildPollContext,
    failFetch,
    failParse,
  } = input;

  // A role's latest payloads: the held ones of a feed that keeps them (every
  // answer since its snapshot, for a role of changes), else this poll's.
  const held = (role: string) => (keptRoles ? keptRoles.payloads[role] : undefined);
  const bytesOf = (roles: readonly string[]) =>
    roles.reduce((sum, role) => {
      const kept = held(role);
      if (kept !== undefined) return sum + heldBytes(kept);
      return sum + payloadBytes({ [role]: fresh[role] ?? [] });
    }, 0);
  const payloadOf = async (role: string): Promise<readonly Buffer[]> => {
    const kept = held(role);
    return kept !== undefined ? heldBuffers(kept) : (fresh[role] ?? []);
  };
  const payloadsOf = async (roles: readonly string[]): Promise<FeedPayloads> =>
    Object.fromEntries(
      await Promise.all(roles.map(async (role) => [role, await payloadOf(role)] as const)),
    );

  const live = liveRoles(src);
  const index = deps.roles?.statusIndex;
  // The whole lists of states, and whether this poll fetched each: a held one
  // was counted when it came, and says nothing new of what ended.
  const lists = live.filter((role) => format.endpoints[role]?.statesComplete === true);
  const listed = lists.every((role) => fetched.includes(role));
  // Only live states came: the snapshot the index was built from stands, so
  // its readings are written without parsing it again.
  if (
    keptRoles !== undefined &&
    index !== undefined &&
    format.kind === "features" &&
    format.parseStatus !== undefined &&
    due.every((role) => live.includes(role))
  ) {
    const parseStatus = format.parseStatus;
    const statusAndFinish = async (): Promise<RunResult> => {
      steps.lap("gate");
      let output: StatusOutput;
      try {
        output = parseStatus(src, await payloadsOf(fetched), ctx, index);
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
      return finishStatusPoll(poll, output, statesComplete, drainSkipped(src.id));
    };
    return deps.parseGate
      ? deps.parseGate.run(bytesOf(fetched), statusAndFinish, src.id)
      : statusAndFinish();
  }

  const roles = dataRoles(src);
  let smnWindow: SmnWindow | undefined;
  let smnPayloads: FeedPayloads | undefined;
  if (src.endpoints["alerts"]?.smnRss) {
    try {
      const payloads = await payloadsOf(roles);
      smnWindow = await smnMessages(
        deps.sql,
        src,
        payloads["alerts"] ?? [],
        attempt.at,
        attempt.id,
        smnRetrieval,
      );
      smnPayloads = { ...payloads, alerts: smnWindow.parseBodies };
    } catch (err) {
      return failFetch(err);
    }
  }
  const parseBytes = smnPayloads ? payloadBytes(smnPayloads) : bytesOf(roles);
  // A large payload parses in the child process, unless its parse reads
  // reference data, which would have to be copied there every poll.
  const parseProcess =
    deps.parseProcess !== undefined &&
    parseBytes >= deps.parseProcess.minBytes &&
    Object.keys(reference).length === 0
      ? deps.parseProcess
      : undefined;

  type ParsedResult =
    | { parsed: ParseOutput; heldPayload: boolean; snapshotInspection?: SnapshotInspection }
    | { failed: RunResult };

  const parseApart = async (child: ParseProcess): Promise<ParsedResult> => {
    const heldPayload = parseBytes > 0;
    const payloads = Object.fromEntries(
      roles.map((role) => [
        role,
        smnPayloads
          ? (smnPayloads[role] ?? []).map((data) => ({ data, gzipped: false }))
          : (held(role) ?? (fresh[role] ?? []).map((data) => ({ data, gzipped: false }))),
      ]),
    );
    try {
      const parsed = await child.parse({ feed: src, payloads, ctx });
      for (const [reason, count] of Object.entries(parsed.skipped)) {
        recordSkipped(src.id, reason as SkipReason, count);
      }
      if (deps.roles) delete deps.roles.statusIndex;
      return {
        parsed: parsed.output,
        heldPayload,
        ...(parsed.inspection ? { snapshotInspection: parsed.inspection } : {}),
      };
    } catch (err) {
      if (err instanceof ParseProcessError && err.stage === "payloads") {
        return { failed: await failFetch(err) };
      }
      if (deps.roles) delete deps.roles.statusIndex;
      return { failed: await failParse(err) };
    }
  };

  // The payloads live through the parse only: the write needs the drafts.
  const parseLatest = async (): Promise<ParsedResult> => {
    if (parseProcess !== undefined) return parseApart(parseProcess);
    let payloads: FeedPayloads;
    let snapshotInspection: SnapshotInspection | undefined;
    let heldPayload: boolean;
    try {
      payloads = smnPayloads ?? (await payloadsOf(roles));
      snapshotInspection = inspectSnapshotCompleteness(src, payloads["main"] ?? []);
      heldPayload = Object.values(payloads).some((buffers) => buffers.some((b) => b.length > 0));
    } catch (err) {
      return { failed: await failFetch(err) };
    }
    // The index stands for the publication this parse replaces; a poll that
    // fails leaves none, so the next one parses in full again.
    if (deps.roles) delete deps.roles.statusIndex;
    try {
      // A complete-snapshot source is read through its format's reporting
      // path, which reconciles partitions by source identity and refuses a
      // candidate it cannot fully account for.
      return {
        parsed: format.parse(src, payloads, ctx),
        heldPayload,
        ...(snapshotInspection ? { snapshotInspection } : {}),
      };
    } catch (err) {
      return { failed: await failParse(err) };
    }
  };

  const parseAndFinish = async (): Promise<RunResult> => {
    deps.acquisitionCheck?.();
    steps.lap("gate");
    const latest = await parseLatest();
    if ("failed" in latest) return latest.failed;
    steps.lap("parse");
    const { parsed, heldPayload, snapshotInspection } = latest;
    const dwdStationPayloads =
      src.format === "dwd-cdc-10min"
        ? await payloadsOf(roles.filter((role) => role.endsWith("_stations")))
        : undefined;
    const poll = buildPollContext(smnWindow);
    if (!listed) poll.statesComplete = false;
    const result = await finishPoll(poll, format, parsed, {
      heldPayload,
      ...(snapshotInspection ? { snapshotInspection } : {}),
      ...(dwdStationPayloads ? { dwdStationPayloads } : {}),
    });
    // Without its whole lists, the parse may have built an index that lacks
    // what only they place or replace: the next poll parses in full instead.
    if (
      keptRoles &&
      live.length > 0 &&
      listed &&
      result.error === undefined &&
      parsed.statusIndex
    ) {
      keptRoles.statusIndex = parsed.statusIndex;
      if (lists.length > 0) keptRoles.statusIndexWhole = result.withheld === undefined;
    }
    return result;
  };

  // The drafts of a large payload stay on the heap until their write
  // commits, so the gate holds through the write, not just the parse.
  return deps.parseGate ? deps.parseGate.run(parseBytes, parseAndFinish, src.id) : parseAndFinish();
}
