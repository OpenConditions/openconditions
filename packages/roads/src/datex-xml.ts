import {
  multilingual as datexMultilingual,
  datexPublications,
  recordBody as datexRecordBody,
  datexRoot,
  getXmlAttribute,
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  isXmlObject,
  stripXmlNamespace,
  type XmlObject,
  xmlNodeToArray,
  xmlText,
} from "@openconditions/datex2";
import type { Text } from "@openconditions/model";

/** DATEX model versions the situation parser reads. */
export const READ_MODEL_VERSIONS = new Set([2, 3]);

/** The non-placeholder values of a vocabulary list of either DATEX version. */
export const standardValues = (...lists: readonly (readonly string[])[]): ReadonlySet<string> =>
  new Set(lists.flat().filter((v) => v !== "_extended"));

/**
 * The DATEX model version a document declares: its `modelBaseVersion`, else
 * the major version of the DATEX namespace it binds (v1's
 * `http://datex2.eu/schema/1_0/1_0`); undefined when it declares neither.
 */
export function datexModelVersion(input: string | Buffer): number | undefined {
  const head =
    typeof input === "string" ? input.slice(0, 8192) : input.subarray(0, 8192).toString("utf8");
  const declared = /\bmodelBaseVersion\s*=\s*["']\s*(\d+)/.exec(head)?.[1];
  if (declared !== undefined) return Number(declared);
  const namespace = /["']http:\/\/datex2\.eu\/schema\/(\d+)[/_]/.exec(head)?.[1];
  return namespace === undefined ? undefined : Number(namespace);
}

/** An XML Schema boolean (`true`, `false`, `1`, `0`); undefined for anything else. */
export function xsBoolean(raw: string | undefined): boolean | undefined {
  switch (raw) {
    case "true":
    case "1":
      return true;
    case "false":
    case "0":
      return false;
    default:
      return undefined;
  }
}

export function text(node: unknown): string | undefined {
  return xmlText(node);
}

export function multilingual(node: unknown, lang: string): string | undefined {
  if (!isXmlObject(node)) return undefined;

  const comment = getXmlChild(node, "comment") ?? node;
  const values = getXmlChild(comment, "values");

  if (values) {
    const valueNodes = xmlNodeToArray(values["value"]).filter(isXmlObject);
    const match = valueNodes.find(
      (v) => getXmlAttribute(v, "lang") === lang || getXmlAttribute(v, "lang")?.startsWith(lang),
    );
    if (match) return text(match);
    const first = valueNodes[0];
    if (first) return text(first);
  }

  return text(comment);
}

/**
 * A public comment's multilingual block (the `comment` it wraps, or the node
 * itself) in every language it carries, in document order.
 */
export function multilingualText(node: unknown): Text | undefined {
  if (!isXmlObject(node)) return undefined;
  const out: Text = datexMultilingual(getXmlChild(node, "comment") ?? node).map(
    ({ lang, value }) => ({ lang, text: value }),
  );
  return out.length > 0 ? out : undefined;
}

/** First descendant element (anywhere in the subtree) with the given local name. */
export function findFirst(node: unknown, localName: string): XmlObject | undefined {
  if (Array.isArray(node)) {
    for (const x of node) {
      const f = findFirst(x, localName);
      if (f) return f;
    }
    return undefined;
  }
  if (!isXmlObject(node)) return undefined;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("@_")) continue;
    if (stripXmlNamespace(key) === localName && isXmlObject(value)) return value;
    const f = findFirst(value, localName);
    if (f) return f;
  }
  return undefined;
}

/** All descendant elements (anywhere in the subtree) with the given local name, in document order. */
export function descendantsNamed(
  node: unknown,
  localName: string,
  out: XmlObject[] = [],
): XmlObject[] {
  if (Array.isArray(node)) {
    for (const x of node) descendantsNamed(x, localName, out);
    return out;
  }
  if (!isXmlObject(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("@_")) continue;
    if (stripXmlNamespace(key) === localName) {
      out.push(...xmlNodeToArray(value).filter(isXmlObject));
    }
    descendantsNamed(value, localName, out);
  }
  return out;
}

/** All leaf text values (anywhere in the subtree) of elements with the given local name. */
export function collectLeaf(node: unknown, localName: string, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const x of node) collectLeaf(x, localName, out);
    return out;
  }
  if (!isXmlObject(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("@_")) continue;
    if (stripXmlNamespace(key) === localName) {
      const t = xmlText(value);
      if (t) out.push(t);
    }
    collectLeaf(value, localName, out);
  }
  return out;
}

/** Objects that directly carry a named value, so sibling comparator tokens stay associated with it. */
export function valueContexts(
  node: unknown,
  localName: string,
  out: XmlObject[] = [],
): XmlObject[] {
  if (Array.isArray(node)) {
    for (const item of node) valueContexts(item, localName, out);
    return out;
  }
  if (!isXmlObject(node)) return out;
  if (Object.keys(node).some((key) => stripXmlNamespace(key) === localName)) out.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (!key.startsWith("@_")) valueContexts(value, localName, out);
  }
  return out;
}

export function leafNumber(rec: XmlObject, name: string): number | undefined {
  const raw = collectLeaf(rec, name)[0];
  const n = raw != null ? Number(raw) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** Presence, including empty/malformed elements, matters for VILD refusal. */
export function hasElement(node: unknown, name: string): boolean {
  if (Array.isArray(node)) return node.some((child) => hasElement(child, name));
  if (!isXmlObject(node)) return false;
  return Object.entries(node).some(
    ([key, child]) =>
      !key.startsWith("@_") && (stripXmlNamespace(key) === name || hasElement(child, name)),
  );
}

export interface SituationRecord {
  rec: XmlObject;
  situationSeverity: string;
  publicationTime?: string;
  situationId?: string;
  relatedSituations?: string[];
}

function situationIdOf(situation: XmlObject): string | undefined {
  return (
    getXmlAttribute(situation, "id") ||
    getXmlChildText(situation, "idG") ||
    getXmlChildText(situation, "id")
  );
}

/**
 * The situations a situation names as related (`relatedSituation`): v3 refers
 * to each by its `objectReference`, v2 by the reference's own `id`.
 */
function relatedSituationsOf(sit: XmlObject): string[] {
  return getXmlChildren(sit, "relatedSituation").flatMap((related) => {
    const id =
      getXmlAttribute(getXmlChild(related, "objectReference"), "id") ??
      getXmlAttribute(related, "id");
    return id?.trim() ? [id.trim()] : [];
  });
}

export function listSituationRecords(doc: XmlObject): SituationRecord[] {
  const root = datexRoot(doc);
  let publication: XmlObject | undefined = datexPublications(doc)[0]?.body;

  if (!publication) {
    for (const [key, value] of Object.entries(root)) {
      if (key.startsWith("@_")) continue;
      const stripped = stripXmlNamespace(key);
      if (
        stripped.endsWith("Publication") ||
        stripped === "payload" ||
        stripped === "payloadPublication"
      ) {
        const candidate = xmlNodeToArray(value).find(isXmlObject);
        if (candidate && ("situation" in candidate || "publicationTime" in candidate)) {
          publication = candidate;
          break;
        }
      }
    }
  }

  // National Highways (England) and similar emit the publication AS the document
  // root (e.g. <D2Payload> carrying <feedType>SituationPublication</feedType>)
  // with <situation> children directly inside it — no nested payload /
  // ...Publication wrapper for the loops above to match. As a last resort, accept
  // any root child object that directly holds situations.
  if (!publication) {
    for (const [key, value] of Object.entries(root)) {
      if (key.startsWith("@_")) continue;
      const candidate = xmlNodeToArray(value).find(isXmlObject);
      if (candidate && "situation" in candidate) {
        publication = candidate;
        break;
      }
    }
  }

  if (!publication) return [];

  const publicationTime = getXmlChildText(publication, "publicationTime");
  const situations = getXmlChildren(publication, "situation");
  return situations.flatMap((sit) => {
    const sitSeverity = text(sit["overallSeverity"]) ?? "";
    const situationId = situationIdOf(sit);
    const relatedSituations = relatedSituationsOf(sit);
    return getXmlChildren(sit, "situationRecord").map((rec) => ({
      rec,
      situationSeverity: sitSeverity,
      publicationTime,
      ...(situationId ? { situationId } : {}),
      ...(relatedSituations.length > 0 ? { relatedSituations } : {}),
    }));
  });
}

/** Field names that mark a node as the situationRecord body (not a wrapper). */
const RECORD_BODY_MARKERS = [
  "situationRecordVersionTime",
  "situationRecordCreationTime",
  "locationReference",
  "validity",
];

/**
 * The effective situationRecord body and its class name. National Highways and
 * others use the v3 substitution group (`<situationRecord><sit{Class}>…`) with no
 * xsi:type; there the real body — and the only locationReference the geometry
 * walk can reach — is one level down, and the wrapper name carries the class
 * (`sitRoadOrCarriagewayOrLaneManagement` → `RoadOrCarriagewayOrLaneManagement`).
 */
export function recordBody(rawRec: XmlObject): { body: XmlObject; className?: string } {
  return datexRecordBody(rawRec, { markers: RECORD_BODY_MARKERS, classPrefix: "sit" });
}
