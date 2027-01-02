import {
  addSkips,
  countSkipped,
  emptyParseOutput,
  keepStored,
  type ParseOutput,
  type RecordSkipReason,
  recordEnded,
  recordSkipped,
  type SkipCounts,
  type SkipReason,
} from "@openconditions/ingest-framework/importer";
import { CAP_1_2, capReferences } from "@openconditions/model-hazards";
import { type HazardsFeed, isRecord, situationId } from "../records.js";
import { capToken, currentMessages, replacedBy } from "./messages.js";
import {
  type CapSituationOptions,
  capDrafts,
  capEnd,
  capInstant,
  hazardLocalId,
} from "./situations.js";
import type { CapAlert, CapInfo } from "./types.js";

export type CapOutputOptions = Omit<CapSituationOptions, "groupId"> & {
  /** Validation probes do not report the same records twice. */
  reportSkips?: boolean;
  rejectMalformed?: boolean;
  /**
   * Whether an info block warns of anything; each does by default. A message
   * none of whose blocks does still supersedes what it refers to.
   */
  warns?: (info: CapInfo) => boolean;
  /** When a message was fetched that is not of this poll, for a feed that reads earlier answers again. */
  answeredAt?: (alert: CapAlert) => string | undefined;
  /**
   * Payloads or entries that did not decode into a message, by the reason
   * each is skipped: input records, each one message.
   */
  undecoded?: Partial<Record<RecordSkipReason, number>>;
};

const HEADER = ["identifier", "sender", "sent", "status", "msgType", "scope"] as const;

/** Whether a header field holds one of the tokens CAP 1.2 enumerates for it. */
const isToken = (values: readonly string[], value: unknown) => values.includes(capToken(value));

/**
 * Whether a message carries the header every situation of it needs: each
 * field present, `sent` a time with its zone, and `status`, `msgType` and `scope` CAP 1.2
 * tokens, which are case-sensitive.
 */
const readable = (alert: CapAlert) =>
  HEADER.every((field) => capToken(alert[field]) !== "") &&
  capInstant(alert.sent) !== undefined &&
  isToken(CAP_1_2.status, alert.status) &&
  isToken(CAP_1_2.msgType, alert.msgType) &&
  isToken(CAP_1_2.scope, alert.scope);

/**
 * The message types that warn of nothing: `Ack` acknowledges the messages
 * it references and `Error` rejects them (CAP 1.2, 3.2.1), so neither is a
 * hazard of its own.
 */
const NO_HAZARD = new Set(["Ack", "Error"]);

/**
 * Whether every hazard of a message ended (`capEnd`) before the poll read
 * it. A message log (the ECCC Datamart) still lists such a message, which
 * would otherwise be published only for the sweep to end it.
 */
function expiredAt(
  alert: CapAlert,
  fetchedAt: string,
  endOf: CapSituationOptions["endOf"],
): boolean {
  const at = Date.parse(fetchedAt);
  const infos = (Array.isArray(alert.info) ? alert.info : []).filter(isRecord);
  return (
    infos.length > 0 &&
    infos.every((i) => {
      const end = Date.parse(capEnd(i, endOf) ?? "");
      return !Number.isNaN(end) && end < at;
    })
  );
}

/**
 * Every message of one parse as situations, with the record accounting a
 * complete snapshot owes: `inputCount` the messages, `terminal` those that
 * end here by design, `accepted` the situations. A quiet poll with no
 * message is an accounted zero, which publishes zero instead of being
 * refused.
 *
 * A message ends here when it is superseded by another message of the parse,
 * expired before the poll, a cancel without info blocks (it ends its warning
 * and describes nothing), says there is nothing to warn of (`warns`), or is
 * not meant as a public warning: a `status` other
 * than `Actual` (an exercise, a system message, a test or a draft, which
 * CAP 1.2 says are not real or not actionable), a `scope` other than
 * `Public` (CAP's `Restricted` and `Private` are for named recipients only,
 * not for republishing), or an `Ack` or `Error`.
 *
 * What does not read is skipped under its reason in the feed's skip counts
 * (`recordSkipped`), never the parse: a message without its header or with a
 * header token CAP does not define, an alert or update with no info block,
 * and a hazard whose CAP does not read are `malformed`; a category or
 * response type CAP does not define is left out of a hazard that is kept
 * (`unknown_value`).
 */
export function capOutput(
  alerts: readonly CapAlert[],
  feed: HazardsFeed,
  opts: CapOutputOptions,
): ParseOutput {
  const {
    undecoded = {},
    reportSkips = true,
    rejectMalformed = false,
    warns = () => true,
    answeredAt = () => undefined,
    ...situationOpts
  } = opts;
  const out = emptyParseOutput();
  let skipped: SkipCounts = { ...undecoded };
  const skip = (reason: SkipReason, count = 1) => {
    skipped = addSkips(skipped, { [reason]: count });
  };
  const undecodedCount = Object.values(undecoded).reduce((sum, n) => sum + (n ?? 0), 0);
  let terminal = 0;
  const unique = new Map<string, CapAlert>();
  // Messages that cannot be read are unique records too, each skipped: a
  // poll whose every non-terminal record was skipped is told apart from a
  // quiet one by the skipped records against `uniqueCount - terminal`.
  let unreadableMessages = undecodedCount;
  let duplicates = 0;
  /**
   * Says what a message that cannot be read is stored under, when it gives its id: its own
   * hazards, and as an update of which nothing can be read those of the messages it continues.
   * It counts as named only where it says how many hazards these are, or has none of its own.
   */
  const keep = (alert: CapAlert, lost = true): 0 | 1 => {
    if (!reportSkips) return 0;
    const identifier = capToken(alert.identifier);
    const type = capToken(alert.msgType);
    // One that only speaks of other messages is none of the hazards that are missing.
    const ofOthers = type === "Cancel" || NO_HAZARD.has(type);
    if (identifier === "" && !ofOthers) return 0;
    const infos = Array.isArray(alert.info) ? alert.info.length : 1;
    // A cancel may itself be stored, as the cancelled hazards it describes.
    const describes = !ofOthers || (type === "Cancel" && alert.info != null && infos > 0);
    const own =
      identifier === "" || !describes
        ? []
        : Array.from({ length: Math.max(1, infos) }, (_, n) => hazardLocalId(identifier, n));
    const continued = lost && !ofOthers ? replacedBy([alert]) : [];
    const named = ofOthers || (Array.isArray(alert.info) && continued.length === 0) ? 1 : 0;
    const ids = [...own, ...continued].map((id) => situationId(feed, id));
    keepStored(feed.id, ids, named);
    return named;
  };
  /** Whether a message says that what it refers to is over, whatever else of it cannot be read. */
  const isOver = (alert: CapAlert) =>
    capToken(alert.status) === "Actual" &&
    (capToken(alert.msgType) === "Cancel" ||
      (Array.isArray(alert.info) &&
        alert.info.length > 0 &&
        alert.info.every((i) => isRecord(i) && !warns(i))));
  const ending: CapAlert[] = [];
  let named = 0;
  for (const alert of alerts) {
    if (!readable(alert)) {
      skip("malformed");
      const over = isOver(alert);
      if (over) ending.push(alert);
      named += keep(alert, !over);
      unreadableMessages++;
    } else if (unique.has(alert.identifier)) {
      duplicates++;
    } else {
      unique.set(alert.identifier, alert);
    }
  }
  const actual = [...unique.values()].filter((a) => capToken(a.status) === "Actual");
  terminal += unique.size - actual.length;
  // Keep the published key encoding, including split suffixes. Distinct CAP
  // identities must never alias a draft or one of its reference targets.
  const owners = new Map<string, string>();
  const claim = (identifier: string, id = situationId(feed, identifier)) => {
    const owner = owners.get(id);
    if (owner !== undefined && owner !== identifier)
      throw new Error("CAP: conflicting situation id");
    owners.set(id, identifier);
  };
  for (const alert of actual) {
    claim(alert.identifier);
    if (typeof alert.references === "string")
      for (const ref of capReferences(alert.references)) claim(ref.identifier);
  }
  const cancelled = new Set(replacedBy(ending));
  /** The messages of which nothing can be read: what they continue is still listed by them. */
  const lost = new Set<CapAlert>();
  // An update or cancel supersedes what it references whoever it is for.
  const { current, superseded, groupOf } = currentMessages(actual);
  terminal += superseded;
  for (const alert of current) {
    if (
      NO_HAZARD.has(capToken(alert.msgType)) ||
      capToken(alert.scope) !== "Public" ||
      cancelled.has(alert.identifier)
    ) {
      terminal++;
      continue;
    }
    if (!Array.isArray(alert.info) || alert.info.length === 0) {
      // A cancel ends its warning; an alert or update without info names no hazard.
      if (capToken(alert.msgType) === "Cancel") terminal++;
      else {
        skip("malformed");
        named += keep(alert);
        lost.add(alert);
      }
      continue;
    }
    if (expiredAt(alert, opts.fetchedAt, opts.endOf)) {
      terminal++;
      continue;
    }
    const info = alert.info.filter((i) => !isRecord(i) || warns(i));
    if (info.length === 0) {
      terminal++;
      continue;
    }
    const groupId = groupOf(alert.identifier);
    const drafts = capDrafts({ ...alert, info }, feed, {
      ...situationOpts,
      fetchedAt: answeredAt(alert) ?? opts.fetchedAt,
      groupId,
    });
    for (const draft of drafts.drafts) {
      claim(alert.identifier, String(draft["id"]));
      out.situations.push(draft);
    }
    skipped = addSkips(skipped, drafts.skipped);
    // Its other hazards are drafted under the ids they have.
    const { malformed = 0 } = drafts.skipped;
    const none = drafts.drafts.length === 0 && !isOver(alert);
    if (none) lost.add(alert);
    if (malformed > 0 && keep(alert, none) > 0) named += malformed;
  }
  if (rejectMalformed && (skipped.malformed ?? 0) > 0)
    throw new Error("SMN: unusable CAP hazard refuses the bulletin");
  if (reportSkips) {
    // What a message updates or cancels has ended by its word, and is none of those nobody can read.
    for (const id of replacedBy([...actual.filter((alert) => !lost.has(alert)), ...ending]))
      recordEnded(feed.id, situationId(feed, id));
    countSkipped(feed.id, "malformed", named);
    for (const [reason, count] of Object.entries(skipped) as [SkipReason, number][])
      recordSkipped(feed.id, reason, reason === "malformed" ? count - named : count);
  }
  out.records = {
    inputCount: alerts.length + undecodedCount,
    uniqueCount: unique.size + unreadableMessages,
    duplicates,
    accepted: out.situations.length,
    terminal,
    unlocatable: 0,
    situationRecords: Object.fromEntries(out.situations.map((s) => [String(s["id"]), 1])),
  };
  return out;
}
