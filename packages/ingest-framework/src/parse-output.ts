import type { Facts, OutputFacts, Receipt } from "@openconditions/importer-contract";
import type { MergedSource } from "@openconditions/model";

export type { SnapshotAccounting } from "@openconditions/importer-contract";

/** A record a parser produced, before the write seam seals it: plain data the registry validates. */
export type RecordDraft = Record<string, unknown>;

/** Role → the payloads of that role's latest fetch. */
export type FeedPayloads = Readonly<Record<string, readonly Buffer[]>>;

/** A planned request that was answered, with its body where it had one. */
export type AnsweredRequest = Receipt & { body?: Buffer };

/** What a decode is given beside its payloads. */
export interface ParseContext extends Facts {
  /** Decoded reference data by role. */
  reference: Readonly<Record<string, unknown>>;
  /** The slot's state as the host last accepted it, and the poll it is of. */
  state?: SlotState & { asOf: string };
  /** Every answer of the plan that acquired the payloads, in the order asked. */
  answers?: readonly AnsweredRequest[];
  /**
   * When the publisher gave a payload that is not of this poll: its address failed, or was
   * not asked, and its last answer is read again. What such a body leaves undated is as old
   * as that, and not as `fetchedAt`. Undefined for an answer of this poll.
   */
  answeredAt?(body: Buffer): string | undefined;
  /**
   * Reports that the payload names something the reference data of `role` does
   * not hold, such as a newer revision of a site. The data is then loaded
   * again before its cadence is up, though not on every poll.
   */
  referenceOutdated?(role: string): void;
}

/** A slot's state as bytes of its own format, in a version its descriptor names. */
export interface SlotState {
  version: number;
  data: Uint8Array;
}

/**
 * Where a live status record's reading belongs, as a format's full parse
 * placed it: the station that published the record, the charge point (and
 * connector) it names, and what else the format needs to read the status
 * without the snapshot.
 */
export interface StatusSubject {
  /** The station's own id: the reading's record id. */
  stationId: string;
  /** Captured upstream publishers retained by the full parse for status-only polls. */
  upstream?: MergedSource["upstream"];
  evseKey?: string;
  connectorId?: string;
  /** The station's `[lon, lat]`, which the reading is located at. */
  point?: readonly [number, number];
  /** The zone the publisher's times without an offset are in. */
  timeZone?: string;
  /**
   * The state the snapshot itself gave the record, as the source wrote it,
   * and when that state last changed: read where no status answer names the
   * record, as the full parse reads it.
   */
  snapshotStatus?: string;
  snapshotAt?: string;
  /** The site and component the parse moved the reading to, when it merged the station into one. */
  featureId?: string;
  componentKey?: string;
}

/**
 * The subjects of a feed's live status records by the record's own id (an
 * EVSE uid, a charge point id), as the format's last full parse found them.
 * A key may name several subjects where the snapshot repeats it.
 */
export type StatusIndex = ReadonlyMap<string, readonly StatusSubject[]>;

/** Explicit provider revision authority; absence of a channel carries no withdrawal authority. */
export interface ObservationRevision {
  featureId: string;
  property: string;
  measuredAt: string;
  rank: string;
  signature: string;
  suppressed: boolean;
}

/** The records of a decode and what it states about them. */
export interface DecodedRecords extends OutputFacts {
  situations: RecordDraft[];
  features: RecordDraft[];
  observations: RecordDraft[];
  offers: RecordDraft[];
  observationRevisions?: ObservationRevision[];
}

/** What one poll of a feed parsed into, per record class. */
export interface ParseOutput extends DecodedRecords {
  /** A format that reads status alone: where its status records' readings belong. */
  statusIndex?: StatusIndex;
  /** The state the format proposes in place of the one it was given. */
  state?: SlotState;
}

/** What a status-only poll parsed into: readings, and the status records it could not use. */
export interface StatusOutput {
  observations: RecordDraft[];
  observationRevisions?: ObservationRevision[];
  /** Status records not used: unplaced, or holding a value the format cannot read. */
  rejected: number;
  /** Of `rejected`, those the index does not place, where the format tells the two apart. */
  unplaced?: number;
}

/** An empty parse output, to fill per class. */
export function emptyParseOutput(): ParseOutput {
  return { situations: [], features: [], observations: [], offers: [] };
}
