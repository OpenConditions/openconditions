/** A record a parser produced, before the write seam seals it: plain data the registry validates. */
export type RecordDraft = Record<string, unknown>;

/**
 * How a complete-snapshot source accounted for every input record of one poll.
 * Counts are of source records; a record served by two partitions counts once.
 */
export interface SnapshotAccounting {
  inputCount: number;
  uniqueCount: number;
  duplicates: number;
  accepted: number;
  terminal: number;
  /** Records still published whose place could not be read this poll. */
  unlocatable: number;
  /** The situations those records belong to: a poll that cannot place them must not end them. */
  unlocatableSituations: string[];
  /** The source's local ids of those records, which their effects' ids begin with. */
  unlocatableRecords: string[];
  /** Per drafted situation id, how many accepted records it folds. */
  situationRecords: Record<string, number>;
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
  upstream?: import("@openconditions/model").MergedSource["upstream"];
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

/** Trusted native RFS clocks; never populated from catalogue or payload configuration. */
export interface NswRfsOrdering {
  published: string;
  incidents: { id: string; sent: string; content: string; expiry: string }[];
}

/** What one poll of a feed parsed into, per record class. */
/**
 * What one aggregator contributed to a feed that relays several, over the
 * records of one payload. Counts only, so an operator can see one of them fall
 * silent or disagree behind a feed that still answers.
 */
export interface AggregatorReport {
  records: number;
  /** Of `records`, those of a subject the feed's own base does not hold. */
  unplaced: number;
  /** Subjects it states otherwise than another aggregator does, published as unknown. */
  contradicted: number;
  /** The newest time it gives a record, a UTC instant; absent when none reads. */
  newestAt?: string;
}

/** Aggregator reports by the name the source gives each. */
export type AggregatorReports = Readonly<Record<string, AggregatorReport>>;

export interface ParseOutput {
  /** False when the provider's current-snapshot contract is not qualified; the worker must retain last-good publication. */
  snapshotQualified?: boolean;
  nswRfsOrdering?: NswRfsOrdering;
  /** Explicit publication authority; omitted fields preserve existing formats. */
  publication?: {
    featuresComplete: boolean;
    offersComplete: boolean;
    statesComplete: boolean;
    sourcePublishedAt?: string;
    /**
     * For a source with several publishers, a missing site outside these
     * prefixes or listed in `unread` expires `graceSec` after the first poll
     * that lacked it. Its offers share that deadline. A site the poll does
     * report still determines which offers belong to it, even if another
     * row made its publisher's list incomplete. Omit for a complete source.
     */
    stated?: { idPrefixes: string[]; unread: string[]; graceSec: number };
  };
  /** Explicit false preserves absent features and display series until provider qualification. */
  featuresComplete?: boolean;
  situations: RecordDraft[];
  /** False withholds absence-based withdrawal; omitted preserves the format's established complete publication. Independent of received-row accounting. */
  situationsComplete?: boolean;
  features: RecordDraft[];
  observations: RecordDraft[];
  observationRevisions?: ObservationRevision[];
  offers: RecordDraft[];
  /**
   * The offers' role had no payload, and the components' `tariffRefs` are all
   * the offers the source names for them, held here or not: none on a
   * component means it names none. The publication keeps the references to
   * stored offers that still stand and drops the others. Unset, a component
   * without references says nothing of its offers.
   */
  offersNamedOnly?: true;
  /** A complete-snapshot source's record accounting. */
  records?: SnapshotAccounting;
  /** Source records the parse could not use (a station with no usable position), counted as rejected. */
  rejected?: number;
  /** A format that reads status alone: where its status records' readings belong. */
  statusIndex?: StatusIndex;
  /** A source that relays several aggregators and names each record's: what each contributed. */
  aggregators?: AggregatorReports;
  /** The publisher cut its answer at a result cap: records past it are missing. */
  truncated?: boolean;
  /** SMN rolling bulletin: explicit decisions, never absence authority. */
  smn?: {
    partial: true;
    accepted: number;
    terminal: number;
    retained: number;
    expired: number;
    withheld: number;
    diagnostics: { variant: string; reason: string; references: unknown[] }[];
    suppress: string[];
  };
  /** Exact reviewed feature publication verified by its parser. Shrink guards still apply. */
  qualifiedFeatureSnapshot?: boolean;
  /** The format independently qualified the entire feature snapshot, including an empty one. */
  featureSnapshotComplete?: true;
}

/** What a status-only poll parsed into: readings, and the status records it could not use. */
export interface StatusOutput {
  observations: RecordDraft[];
  observationRevisions?: ObservationRevision[];
  /** Status records not used: unplaced, or holding a value the format cannot read. */
  rejected: number;
  /** Of `rejected`, those the index does not place, where the format tells the two apart. */
  unplaced?: number;
  /** As `ParseOutput.aggregators`. */
  aggregators?: AggregatorReports;
}

/** An empty parse output, to fill per class. */
export function emptyParseOutput(): ParseOutput {
  return { situations: [], features: [], observations: [], offers: [] };
}
