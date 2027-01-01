import { parseXmlDocument } from "@openconditions/datex2";
import type { SnapshotInspection } from "@openconditions/importer-contract";
import { decodeLayout, type ReaderFeed } from "@openconditions/ingest-framework/importer";

function valueAtPath(value: unknown, path: string): unknown {
  if (path === "$" || path === "") return value;
  let current = value;
  for (const key of path.split(".")) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function countXmlRecordElements(value: unknown, element: string): number {
  if (Array.isArray(value)) {
    return value.reduce((count, child) => count + countXmlRecordElements(child, element), 0);
  }
  if (value == null || typeof value !== "object") return 0;
  let count = 0;
  for (const [key, child] of Object.entries(value)) {
    if (key === element) count += Array.isArray(child) ? child.length : 1;
    else count += countXmlRecordElements(child, element);
  }
  return count;
}

function findXmlElements(value: unknown, element: string): unknown[] {
  if (Array.isArray(value)) return value.flatMap((child) => findXmlElements(child, element));
  if (value == null || typeof value !== "object") return [];
  const matches: unknown[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (key === element) matches.push(...(Array.isArray(child) ? child : [child]));
    matches.push(...findXmlElements(child, element));
  }
  return matches;
}

function xmlPublicationType(value: unknown): string | undefined {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = (value as Record<string, unknown>)["@_type"];
  if (typeof raw !== "string") return undefined;
  return raw.slice(raw.lastIndexOf(":") + 1);
}

/** A record by its own id, or by all it says where it has none at `idPath`. */
function identityOf(record: unknown, idPath: string | readonly string[] = []): string {
  const ids = [idPath].flat().map((path) => valueAtPath(record, path));
  return JSON.stringify(ids.length > 0 && !ids.includes(undefined) ? ids : record);
}

/**
 * Holds a payload to the snapshot contract its feed declares. It reads the
 * whole document, so it runs in the child, beside the reader.
 */
export function inspectSnapshotCompleteness(
  src: Pick<ReaderFeed, "snapshot">,
  buffers: readonly Buffer[],
): SnapshotInspection {
  const contract = src.snapshot;
  if (!contract) return { complete: false, completeEmpty: false };
  if (contract.qualification === "pending") {
    throw new Error("snapshot completeness: inventory qualification pending");
  }
  if (contract.csv) {
    for (const buffer of buffers) {
      let quoted = false;
      let columns = 1;
      let expected: number | undefined;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch === 34) {
          if (quoted && buffer[i + 1] === 34) i++;
          else quoted = !quoted;
        } else if (!quoted && ch === 44) columns++;
        else if (!quoted && ch === 10) {
          expected ??= columns;
          if (columns !== expected)
            throw new Error("snapshot completeness: inconsistent CSV columns");
          columns = 1;
        }
      }
      if (quoted) throw new Error("snapshot completeness: unterminated CSV quote");
      if (
        buffer.length > 0 &&
        buffer[buffer.length - 1] !== 10 &&
        expected !== undefined &&
        columns !== expected
      ) {
        throw new Error("snapshot completeness: truncated CSV row");
      }
    }
    const records = buffers.flatMap((buffer) => decodeLayout("csv", buffer, {}));
    if (records.length < (contract.minimumRecords ?? 1)) {
      throw new Error("snapshot completeness: CSV below qualified minimum record count");
    }
    return {
      complete: contract.completeness === "complete",
      inputRecords: records.length,
      completeEmpty: false,
    };
  }
  if (contract.recordElement) {
    const rootElement = contract.rootElement;
    const publicationElement = contract.publicationElement;
    if (!rootElement) {
      throw new Error("snapshot completeness: expected XML root element");
    }
    if (!publicationElement) {
      throw new Error(
        `snapshot completeness: expected ${contract.publicationType} publication element`,
      );
    }
    let inputRecords = 0;
    for (const buffer of buffers) {
      const document = parseXmlDocument(buffer, {
        removeNSPrefix: true,
        validate: true,
        isArray: () => false,
      });
      const roots = findXmlElements(document, rootElement);
      if (roots.length === 0) {
        throw new Error(`snapshot completeness: expected XML ${rootElement} element`);
      }
      // DATEX II v3 has no wrapper: the root element is the publication.
      const candidates =
        publicationElement === rootElement
          ? roots
          : roots.flatMap((root) => findXmlElements(root, publicationElement));
      const publications = candidates.filter(
        (publication) => xmlPublicationType(publication) === contract.publicationType,
      );
      if (publications.length === 0) {
        throw new Error(
          `snapshot completeness: expected ${contract.publicationType} ${publicationElement}`,
        );
      }
      for (const publication of publications) {
        inputRecords += countXmlRecordElements(publication, contract.recordElement);
      }
    }
    return { complete: true, inputRecords, completeEmpty: inputRecords === 0 };
  }
  if (!contract.recordsPath) return { complete: true, completeEmpty: buffers.length === 0 };

  let inputRecords = 0;
  let declaredTotal: number | undefined;
  const distinct = new Set<string>();
  for (const buffer of buffers) {
    let document: unknown;
    try {
      document = JSON.parse(buffer.toString("utf8"));
    } catch {
      throw new Error(
        `snapshot completeness: ${contract.recordsPath} cannot be read from invalid JSON`,
      );
    }
    const records = valueAtPath(document, contract.recordsPath);
    if (!Array.isArray(records)) {
      throw new Error(`snapshot completeness: ${contract.recordsPath} must be an array`);
    }
    inputRecords += records.length;
    if (contract.totalCountPath) {
      for (const record of records) distinct.add(identityOf(record, contract.idPath));
      const total = valueAtPath(document, contract.totalCountPath);
      if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
        throw new Error(
          `snapshot completeness: ${contract.totalCountPath} must be a non-negative integer`,
        );
      }
      declaredTotal ??= total;
      if (declaredTotal !== total)
        throw new Error("snapshot completeness: inconsistent declared totals");
    }
  }
  if (declaredTotal != null && declaredTotal !== inputRecords) {
    throw new Error(
      `snapshot completeness: source declared ${declaredTotal} records but retrieved ${inputRecords}`,
    );
  }
  // The total is met by a record that came twice as well as by the one it came in place of.
  const repeated = declaredTotal === undefined ? 0 : inputRecords - distinct.size;
  return {
    complete: true,
    inputRecords,
    ...(repeated > 0 ? { repeated } : {}),
    completeEmpty: inputRecords === 0,
  };
}
