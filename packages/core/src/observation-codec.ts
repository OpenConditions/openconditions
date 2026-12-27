import {
  canonicalIdOf,
  contentHash,
  isFusedSourceId,
  observationId,
  type PropertyEntry,
  parseRecordId,
  qualifierKey,
  type Registry,
  sha256Hex,
  subjectKey,
} from "@openconditions/model";

type Rec = Record<string, unknown>;

/** What identifies a series: one subject, property, qualifier set and source. */
export interface SeriesKey {
  subjectKey: string;
  property: string;
  qualifierKey: string;
  sourceId: string;
}

export function seriesKeyOf(record: Rec): SeriesKey {
  return {
    subjectKey: subjectKey(record as Parameters<typeof subjectKey>[0]),
    property: record["property"] as string,
    qualifierKey: qualifierKey(record["qualifiers"] as Rec | undefined),
    sourceId: (record["provenance"] as Rec)["sourceId"] as string,
  };
}

/** Provenance fields that vary between readings of one series, kept per history row. */
const VARYING_PROVENANCE = ["rawRef", "sourceUpdatedAt", "recordVersion"] as const;

/**
 * Provenance fields that vary between the readings of a crowd series: each
 * reading is another report, by its own reporter under its own record id. A
 * feed series keeps its record id in the template, so its readings do not
 * each pay for it.
 */
const CROWD_VARYING_PROVENANCE = ["reporter", "recordId"] as const;

const varyingProvenance = (provenance: Rec): readonly string[] =>
  provenance["origin"] === "crowd"
    ? [...VARYING_PROVENANCE, ...CROWD_VARYING_PROVENANCE]
    : VARYING_PROVENANCE;

/** Only canonical fusion output can recover these three copies from one ID vector. */
function fusionRecordIds(record: Rec): string[] | undefined {
  const p = record["provenance"] as Rec;
  if (
    p["origin"] !== "derived" ||
    typeof p["sourceId"] !== "string" ||
    !isFusedSourceId(p["sourceId"])
  )
    return;
  const id = parseRecordId(record["id"] as string);
  if (
    id === null ||
    id.class !== "observation" ||
    !LOCAL_OBSERVATION_ID.test(id.localId) ||
    p["recordId"] !== id.localId ||
    record["canonicalId"] !== canonicalIdOf(id.namespace, id.localId)
  )
    return;
  const merged = p["mergedSources"];
  const derivation = p["derivedFrom"] as Rec | undefined;
  const refs = derivation?.["records"];
  if (
    !Array.isArray(merged) ||
    merged.length === 0 ||
    derivation?.["method"] !== "fusion" ||
    !Array.isArray(refs) ||
    refs.length !== merged.length
  )
    return;
  const ids: string[] = [];
  for (let i = 0; i < merged.length; i++) {
    const source = merged[i] as Rec | null;
    const ref = refs[i] as Rec | null;
    if (
      source === null ||
      typeof source !== "object" ||
      Array.isArray(source) ||
      ref === null ||
      typeof ref !== "object" ||
      Array.isArray(ref) ||
      typeof source["recordId"] !== "string" ||
      ref["class"] !== "observation" ||
      ref["id"] !== source["recordId"] ||
      Object.keys(ref).length !== 2
    )
      return;
    ids.push(source["recordId"]);
  }
  return ids;
}

/**
 * The parts of an observation every reading of its series shares: what it
 * is about and who published it. A history row stores none of them.
 */
export function templateOf(record: Rec): Rec {
  const provenance = { ...(record["provenance"] as Rec) };
  for (const key of varyingProvenance(provenance)) delete provenance[key];
  if (fusionRecordIds(record) !== undefined) {
    delete provenance["recordId"];
    provenance["mergedSources"] = (provenance["mergedSources"] as Rec[]).map((source) => {
      const { recordId: _id, ...credit } = source;
      return credit;
    });
    const { records: _records, ...method } = provenance["derivedFrom"] as Rec;
    provenance["derivedFrom"] = method;
  }
  return {
    namespace: parseRecordId(record["id"] as string)?.namespace,
    class: record["class"],
    kind: record["kind"],
    property: record["property"],
    domain: record["domain"],
    revision: record["revision"],
    temporality: record["temporality"],
    ...(record["aggregation"] !== undefined ? { aggregation: record["aggregation"] } : {}),
    subject: record["subject"],
    ...(record["qualifiers"] !== undefined ? { qualifiers: record["qualifiers"] } : {}),
    location: record["location"],
    provenance,
  };
}

/** The keys of a stored observation its series template holds. */
const TEMPLATE_KEYS = [
  "class",
  "kind",
  "property",
  "domain",
  "subject",
  "qualifiers",
  "location",
  "revision",
  "temporality",
  "aggregation",
];

const LOCAL_OBSERVATION_ID = /^[0-9a-f]{64}$/;

/**
 * What a series' latest row stores of its reading in effect: the stored
 * observation minus what its series template holds, with only the
 * provenance fields that vary between readings. A regular observation's id
 * keeps only its local hash: the template supplies its namespace, and its
 * canonical id is derived from those two parts when read. The content hash
 * and every time stay as sealed. Nonstandard identities are kept whole.
 */
export function readingOf(record: Rec): Rec {
  const reading: Rec = { ...record };
  for (const key of TEMPLATE_KEYS) delete reading[key];
  const provenance = record["provenance"] as Rec;
  const varying: Rec = {};
  for (const key of varyingProvenance(provenance)) {
    if (provenance[key] !== undefined) varying[key] = provenance[key];
  }
  delete reading["provenance"];
  if (Object.keys(varying).length > 0) reading["provenance"] = varying;
  const id = parseRecordId(record["id"] as string);
  if (
    id !== null &&
    id.class === "observation" &&
    LOCAL_OBSERVATION_ID.test(id.localId) &&
    record["canonicalId"] === canonicalIdOf(id.namespace, id.localId)
  ) {
    reading["id"] = id.localId;
    delete reading["canonicalId"];
  }
  const lineage = fusionRecordIds(record);
  if (lineage !== undefined) reading["_ocFusionRecordIds"] = lineage;
  return reading;
}

/**
 * The stored observation a latest row holds: its series template with the
 * reading's own fields, provenance merged. The SQL function
 * `conditions.observation_record(template, reading)` builds the same.
 */
export function recordOf(template: Rec, reading: Rec): Rec {
  const { namespace: _namespace, provenance, ...shared } = template;
  const { provenance: varying, _ocFusionRecordIds: lineage, ...own } = reading;
  const localId = own["id"];
  if (typeof localId === "string" && LOCAL_OBSERVATION_ID.test(localId)) {
    const namespace = template["namespace"] as string;
    own["id"] = `oc:observation:${namespace}:${localId}`;
    own["canonicalId"] = canonicalIdOf(namespace, localId);
  }
  const credit = { ...(provenance as Rec), ...((varying as Rec | undefined) ?? {}) };
  if (lineage !== undefined) {
    const merged = credit["mergedSources"];
    const method = credit["derivedFrom"] as Rec | undefined;
    if (
      !Array.isArray(lineage) ||
      lineage.length === 0 ||
      !lineage.every((id) => typeof id === "string") ||
      !Array.isArray(merged) ||
      merged.length !== lineage.length ||
      !merged.every(
        (source) => source !== null && typeof source === "object" && !Array.isArray(source),
      ) ||
      credit["origin"] !== "derived" ||
      typeof credit["sourceId"] !== "string" ||
      !isFusedSourceId(credit["sourceId"]) ||
      method?.["method"] !== "fusion" ||
      typeof localId !== "string" ||
      !LOCAL_OBSERVATION_ID.test(localId)
    ) {
      throw new TypeError("Invalid compact fused lineage");
    }
    credit["recordId"] = localId;
    credit["mergedSources"] = merged.map((source: Rec, i: number) => ({
      ...source,
      recordId: lineage[i],
    }));
    credit["derivedFrom"] = {
      ...method,
      records: lineage.map((id) => ({ class: "observation", id })),
    };
  }
  return {
    ...shared,
    ...own,
    provenance: credit,
  };
}

/**
 * Identifies a series template, so a writer sends it only when it changed.
 * The text is the template as written, not canonical: a template is built in
 * one key order (`templateOf`) from records a parser builds in one order, and
 * a template only reordered would be written once more, nothing worse. A
 * flow poll hashes a hundred thousand templates; canonicalising them cost
 * seconds.
 */
export function templateHash(template: Rec): string {
  return sha256Hex(JSON.stringify(template));
}

/** Result types whose value has a column of its own when the property declares that type. */
const COLUMN_TYPES = new Set(["quantity", "count", "boolean", "category", "money"]);

interface ResultColumns {
  value_num: number | null;
  value_money: string | null;
  value_text: string | null;
  value_json: Rec | null;
}

/**
 * A result as history columns. A result of the property's own type keeps its
 * value in a column and leaves out what the registry implies (the unit, the
 * vocabulary); anything else it carries goes to `value_json`. A result of
 * another type (`unknown`, `not_applicable`) is stored whole in `value_json`.
 */
export function encodeResult(result: Rec, spec: PropertyEntry["result"]): ResultColumns {
  const out: ResultColumns = {
    value_num: null,
    value_money: null,
    value_text: null,
    value_json: null,
  };
  const type = result["type"] as string;
  if (type !== spec.type || !COLUMN_TYPES.has(type)) {
    out.value_json = result;
    return out;
  }
  const { type: _type, ...rest } = result;
  const residue: Rec = { ...rest };
  switch (type) {
    case "quantity":
      out.value_num = result["value"] as number;
      delete residue["value"];
      if (residue["unit"] === (spec as { unit: string }).unit) delete residue["unit"];
      break;
    case "count":
      out.value_num = result["value"] as number;
      delete residue["value"];
      break;
    case "boolean":
      out.value_text = String(result["value"]);
      delete residue["value"];
      break;
    case "category":
      out.value_text = result["value"] as string;
      delete residue["value"];
      if (residue["vocabulary"] === (spec as { vocabulary: string }).vocabulary) {
        delete residue["vocabulary"];
      }
      break;
    case "money":
      out.value_money = result["amount"] as string;
      delete residue["amount"];
      break;
  }
  out.value_json = Object.keys(residue).length > 0 ? residue : null;
  return out;
}

/** The inverse of {@link encodeResult}. */
export function decodeResult(columns: ResultColumns, spec: PropertyEntry["result"]): Rec {
  const json = columns.value_json ?? {};
  if (typeof json["type"] === "string") return json;
  switch (spec.type) {
    case "quantity":
      return { type: "quantity", value: columns.value_num, unit: spec.unit, ...json };
    case "count":
      return { type: "count", value: columns.value_num, ...json };
    case "boolean":
      return { type: "boolean", value: columns.value_text === "true", ...json };
    case "category":
      return { type: "category", value: columns.value_text, vocabulary: spec.vocabulary, ...json };
    case "money":
      return { type: "money", amount: columns.value_money, ...json };
    default:
      throw new TypeError(`a ${spec.type} result is always stored whole`);
  }
}

const NEG_INFINITY = "-infinity";

/**
 * A stored observation as a compact history row: the reading's times,
 * statistic, value and quality, the poll it came from, and in `extra` the
 * few things a reading may carry that neither its series nor these columns
 * hold. `rawPart` is the position of its payload in its poll's payload
 * hashes, when it names one.
 */
export function historyRowOf(
  record: Rec,
  spec: PropertyEntry["result"],
  poll: { fetchId?: number; payloadHashes?: readonly string[] },
): Rec {
  const time = record["phenomenonTime"] as { instant?: string; start?: string; end?: string };
  const forecast = record["forecast"] as Rec | undefined;
  const provenance = record["provenance"] as Rec;
  const rawRef = provenance["rawRef"] as
    | { hash: string; part?: string; pointer?: string }
    | undefined;
  const rawPart =
    rawRef && poll.fetchId !== undefined ? (poll.payloadHashes?.indexOf(rawRef.hash) ?? -1) : -1;
  // A raw history row owns these terms even if the series later changes.
  // Storage interns them in contributor_receipt before inserting the row.
  const extraProvenance: Rec = {
    attribution: provenance["attribution"],
    upstream: provenance["upstream"] ?? [],
    ...(provenance["mergedSources"] !== undefined
      ? { mergedSources: provenance["mergedSources"] }
      : {}),
  };
  if (
    rawRef !== undefined &&
    (rawPart < 0 || rawRef.part !== undefined || rawRef.pointer !== undefined)
  ) {
    extraProvenance["rawRef"] = rawRef;
  }
  for (const key of varyingProvenance(provenance)) {
    if (key !== "rawRef" && provenance[key] !== undefined) extraProvenance[key] = provenance[key];
  }
  const { fetchedAt, ...freshness } = record["freshness"] as Rec;
  const extra: Rec = {
    ...(forecast ? { forecast } : {}),
    ...(Object.keys(extraProvenance).length > 0 ? { provenance: extraProvenance } : {}),
    ...(Object.keys(freshness).length > 0 ? { freshness } : {}),
  };
  for (const key of ["externalIds", "relations", "extras"] as const) {
    if (record[key] !== undefined) extra[key] = record[key];
  }
  return {
    phenomenon_start: time.instant ?? time.start,
    phenomenon_end: time.end ?? null,
    issued_at: (forecast?.["issuedAt"] as string | undefined) ?? NEG_INFINITY,
    result_time: record["resultTime"] ?? null,
    valid_until: record["validUntil"] ?? null,
    fetched_at: fetchedAt,
    recorded_at: record["recordedAt"],
    temporality: record["temporality"],
    aggregation: record["aggregation"],
    ...encodeResult(record["result"] as Rec, spec),
    quality: record["quality"] ?? null,
    baseline: record["baseline"] ?? null,
    fetch_id: rawPart >= 0 ? (poll.fetchId ?? null) : null,
    raw_part: rawPart >= 0 ? rawPart : null,
    extra: Object.keys(extra).length > 0 ? extra : null,
  };
}

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : (value as string));

/**
 * Rebuilds the stored observation a history row was written from, given its
 * series template and, when the row names one, its poll's payload hashes.
 * The id, canonical id and content hash are derived again. Instants read back
 * in UTC with milliseconds: a source's spelling of an instant is not kept
 * (the id already treats two spellings as one point), so the content hash is
 * that of the record as read back. The template supplies series identity and geometry; licensing comes from the reading's immutable capture.
 */
export function recordFromHistory(
  registry: Registry,
  series: Rec,
  row: Rec,
  payloadHashes: readonly string[] = [],
): Rec {
  const { namespace, ...template } = series;
  const property = registry.property(template["property"] as string);
  if (property === undefined) {
    throw new TypeError(`unregistered property ${String(template["property"])}`);
  }
  const extra = (row["extra"] as Rec | null) ?? {};
  const start = iso(row["phenomenon_start"]);
  const end = row["phenomenon_end"] == null ? undefined : iso(row["phenomenon_end"]);
  const recordedAt = iso(row["recorded_at"]);
  const ownProvenance = { ...((extra["provenance"] as Rec | undefined) ?? {}) };
  const receipt = row["captured_provenance"] as Rec | null | undefined;
  const {
    attribution: _currentAttribution,
    upstream: _currentUpstream,
    mergedSources: _currentMerged,
    ...sharedProvenance
  } = template["provenance"] as Rec;
  const captured =
    receipt ?? (ownProvenance["attribution"] !== undefined ? ownProvenance : undefined);
  const provenance: Rec = {
    ...sharedProvenance,
    ...ownProvenance,
    attribution: captured?.["attribution"] ?? {
      provider: "Unknown publisher",
      license: "NOASSERTION",
    },
    ...(Array.isArray(captured?.["upstream"]) && (captured["upstream"] as unknown[]).length > 0
      ? { upstream: captured["upstream"] }
      : {}),
    ...(captured?.["mergedSources"] !== undefined
      ? { mergedSources: captured["mergedSources"] }
      : {}),
  };
  delete provenance["creditReceiptId"];
  if (Array.isArray(provenance["upstream"]) && (provenance["upstream"] as unknown[]).length === 0)
    delete provenance["upstream"];
  if (row["raw_part"] != null && provenance["rawRef"] === undefined) {
    provenance["rawRef"] = { hash: payloadHashes[row["raw_part"] as number] };
  }
  const record: Rec = {
    ...template,
    temporality: row["temporality"],
    phenomenonTime: end === undefined ? { instant: start } : { start, end },
    ...(row["result_time"] != null ? { resultTime: iso(row["result_time"]) } : {}),
    ...(row["valid_until"] != null ? { validUntil: iso(row["valid_until"]) } : {}),
    aggregation: row["aggregation"],
    result: decodeResult(row as unknown as ResultColumns, property.result),
    ...(row["quality"] != null ? { quality: row["quality"] } : {}),
    ...(row["baseline"] != null ? { baseline: row["baseline"] } : {}),
    ...(extra["forecast"] !== undefined ? { forecast: extra["forecast"] } : {}),
    ...(extra["externalIds"] !== undefined ? { externalIds: extra["externalIds"] } : {}),
    ...(extra["relations"] !== undefined ? { relations: extra["relations"] } : {}),
    ...(extra["extras"] !== undefined ? { extras: extra["extras"] } : {}),
    provenance,
    freshness: { fetchedAt: iso(row["fetched_at"]), ...((extra["freshness"] as Rec) ?? {}) },
    revision: 1,
    recordedAt,
  };
  const id = observationId(namespace as string, record as Parameters<typeof observationId>[1]);
  const parsedId = parseRecordId(id);
  if (parsedId == null) {
    throw new Error(`observation-codec: generated invalid record id ${id}`);
  }
  record["id"] = id;
  record["canonicalId"] = canonicalIdOf(namespace as string, parsedId.localId);
  record["contentHash"] = contentHash(record);
  return record;
}
