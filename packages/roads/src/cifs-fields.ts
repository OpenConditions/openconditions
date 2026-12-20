import { toIsoTimestamp } from "@openconditions/core";
import { getXmlAttribute, isXmlObject, parseXmlDocument } from "@openconditions/datex2";
import { type InformationSource, Iso8601 } from "@openconditions/model";

const XML_ARRAY_TAGS = new Set<string>([
  "incident",
  "lane",
  "everyday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

export type PlainObject = Record<string, unknown>;

export type FieldRead =
  | { state: "absent" }
  | { state: "ok"; value: string }
  | { state: "malformed"; raw: unknown };

export type TimestampRead =
  | { state: "absent" }
  | { state: "ok"; value: string; raw: string }
  | { state: "invalid"; raw: string };

export function isPlainObject(value: unknown): value is PlainObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

export function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Strictly distinguishes absent, valid scalar text, and malformed fields
 * (explicit JSON `null`, arrays such as duplicate XML tags, numbers, booleans,
 * or nested objects).
 */
export function readScalarField(node: PlainObject, key: string, format: "xml" | "json"): FieldRead {
  if (!Object.hasOwn(node, key)) return { state: "absent" };
  const raw = node[key];
  if (raw === undefined) return { state: "absent" };
  if (raw === null) return { state: "malformed", raw: null };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? { state: "ok", value: trimmed } : { state: "absent" };
  }
  if (format === "xml" && isXmlObject(raw)) {
    const childKeys = Object.keys(raw).filter((k) => !k.startsWith("@_") && k !== "#text");
    if (childKeys.length > 0) return { state: "malformed", raw };
    const t = raw["#text"];
    if (t === undefined || t === null) return { state: "absent" };
    if (typeof t === "string") {
      const trimmed = t.trim();
      return trimmed.length > 0 ? { state: "ok", value: trimmed } : { state: "absent" };
    }
    return { state: "malformed", raw };
  }
  return { state: "malformed", raw };
}

export function normalizeSpace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function parseStrictNumber(token: string): number | undefined {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) return undefined;
  const n = Number(token);
  return Number.isFinite(n) ? n : undefined;
}

export function parseIntInRange(value: unknown, min: number, max: number): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
  }
  return undefined;
}

export function parseTimestampField(field: FieldRead, timeZone: string | undefined): TimestampRead {
  if (field.state === "absent") return { state: "absent" };
  if (field.state === "malformed") return { state: "invalid", raw: String(field.raw) };
  const iso = toIsoTimestamp(field.value, timeZone);
  if (iso !== undefined && Iso8601.safeParse(iso).success) {
    return { state: "ok", value: iso, raw: field.value };
  }
  return { state: "invalid", raw: field.value };
}

export function parseInformationSource(
  node: PlainObject,
  format: "xml" | "json",
): { ok: true; value?: InformationSource } | { ok: false } {
  let nestedRef: string | undefined;
  let name: string | undefined;
  if (Object.hasOwn(node, "source") && node["source"] !== undefined) {
    const rawSource = node["source"];
    if (rawSource === null || (format === "json" && rawSource === "")) return { ok: false };
    if (rawSource !== "") {
      // Reject duplicate XML <source> arrays and non-object shapes instead of erasing provenance.
      if (!isPlainObject(rawSource)) return { ok: false };
      const refField = readScalarField(rawSource, "reference", format);
      const nameField = readScalarField(rawSource, "name", format);
      if (refField.state === "malformed" || nameField.state === "malformed") return { ok: false };
      if (refField.state === "ok") nestedRef = refField.value;
      if (nameField.state === "ok") name = nameField.value;
    }
  }

  let topRef: string | undefined;
  if (format === "json") {
    const topRefField = readScalarField(node, "reference", format);
    if (topRefField.state === "malformed") return { ok: false };
    if (topRefField.state === "ok") topRef = topRefField.value;
  }

  if (nestedRef !== undefined && topRef !== undefined && nestedRef !== topRef) {
    return { ok: false };
  }
  const ref = nestedRef ?? topRef;
  const out: InformationSource = {};
  if (ref !== undefined) out.id = ref;
  if (name !== undefined) out.name = [{ lang: "und", text: name }];
  return { ok: true, ...(Object.keys(out).length > 0 ? { value: out } : {}) };
}

export function parseParentEventId(node: PlainObject, format: "xml" | "json"): FieldRead {
  if (!Object.hasOwn(node, "parent_event")) return { state: "absent" };
  const raw = node["parent_event"];
  if (raw === undefined) return { state: "absent" };
  if (raw === null) return { state: "malformed", raw: null };
  if (format === "xml") {
    if (!isXmlObject(raw)) return { state: "malformed", raw };
    const id = str(getXmlAttribute(raw, "id"));
    return id ? { state: "ok", value: id } : { state: "malformed", raw };
  }
  if (typeof raw === "string") {
    const id = str(raw);
    return id ? { state: "ok", value: id } : { state: "absent" };
  }
  if (isPlainObject(raw)) {
    const idField = readScalarField(raw, "id", format);
    return idField.state === "ok" ? idField : { state: "malformed", raw };
  }
  return { state: "malformed", raw };
}

export function mergeLocationField(
  flatField: FieldRead,
  nestedField: FieldRead,
  normalize?: (value: string) => string,
): { ok: true; value?: string } | { ok: false; code: "invalid" | "conflict" } {
  if (flatField.state === "malformed" || nestedField.state === "malformed") {
    return { ok: false, code: "invalid" };
  }
  const flatValue = flatField.state === "ok" ? flatField.value : undefined;
  const nestedValue = nestedField.state === "ok" ? nestedField.value : undefined;
  if (flatValue !== undefined && nestedValue !== undefined) {
    const a = normalize ? normalize(flatValue) : flatValue;
    const b = normalize ? normalize(nestedValue) : nestedValue;
    if (a !== b) return { ok: false, code: "conflict" };
    return { ok: true, value: flatValue };
  }
  return { ok: true, value: flatValue ?? nestedValue };
}

function isHttpErrorStatus(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && value >= 400;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed) >= 400;
    return ["error", "failed", "failure"].includes(trimmed.toLowerCase());
  }
  return false;
}

function isJsonFailureEnvelope(doc: PlainObject): boolean {
  if (Object.hasOwn(doc, "error") && doc["error"] != null) return true;
  if (Object.hasOwn(doc, "errors") && doc["errors"] != null) return true;
  if (doc["success"] === false || doc["ok"] === false) return true;
  if (isHttpErrorStatus(doc["status"]) || isHttpErrorStatus(doc["statusCode"])) return true;
  return false;
}

export function extractRawIncidents(input: string | Buffer): {
  format: "xml" | "json";
  incidents: unknown[];
} {
  const raw = (Buffer.isBuffer(input) ? input.toString("utf8") : input)
    .replace(/^\uFEFF/, "")
    .trimStart();

  if (raw.startsWith("{")) {
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch (error) {
      throw new Error(`cifs: invalid JSON document (${(error as Error).message})`);
    }
    if (!isPlainObject(doc)) {
      throw new Error("cifs: expected JSON object root");
    }
    if (isJsonFailureEnvelope(doc)) {
      throw new Error("cifs: JSON error envelope rejected");
    }
    if (!Array.isArray(doc["incidents"])) {
      throw new Error("cifs: expected JSON object with an incidents array");
    }
    return { format: "json", incidents: doc["incidents"] };
  }

  if (raw.startsWith("<")) {
    const doc = parseXmlDocument(raw, {
      ignoreAttributes: false,
      removeNSPrefix: true,
      validate: true,
      isArray: (name) => XML_ARRAY_TAGS.has(name),
    });
    const rootKeys = Object.keys(doc).filter((k) => k !== "?xml");
    if (rootKeys.length !== 1 || rootKeys[0] !== "incidents") {
      throw new Error("cifs: expected XML <incidents> root element");
    }
    const root = doc["incidents"];
    if (root === "" || root === null || root === undefined) {
      return { format: "xml", incidents: [] };
    }
    if (!isXmlObject(root)) {
      throw new Error("cifs: invalid XML <incidents> root element");
    }
    const unexpectedChildren = Object.keys(root).filter(
      (k) => !k.startsWith("@_") && k !== "incident",
    );
    if (unexpectedChildren.length > 0) {
      throw new Error(
        `cifs: unexpected XML child element under <incidents>: ${unexpectedChildren[0]}`,
      );
    }
    const rawList = root["incident"];
    if (rawList === undefined || rawList === null) {
      return { format: "xml", incidents: [] };
    }
    return { format: "xml", incidents: Array.isArray(rawList) ? rawList : [rawList] };
  }

  throw new Error("cifs: unrecognized payload (expected XML <incidents> or JSON object)");
}
