import { stripXmlNamespace } from "@openconditions/datex2";
import { instantMs } from "@openconditions/ingest-framework/importer";
import { SaxesParser } from "saxes";

export type XmlAttributes = Readonly<Record<string, string>>;

/** What a document reader learns as the elements of a document go by. */
export interface XmlHandler {
  /** An element opened: its local name, attributes and the local names above it, nearest last. */
  open(name: string, attributes: XmlAttributes, path: readonly string[]): void;
  /** An element closed: its trimmed text since the last tag, and the local names above it. */
  close(name: string, text: string, path: readonly string[]): void;
}

export interface XmlReader {
  /** Reads on. Chunks may split anywhere. Throws on the first syntax error. */
  write(chunk: string): void;
  /** Ends the document. Throws when it broke off. */
  end(): void;
}

/** The value of an attribute whatever prefix the document gives it, such as `xsi:type`. */
export function prefixedAttribute(attributes: XmlAttributes, name: string): string | undefined {
  for (const key in attributes) {
    if (key !== name && stripXmlNamespace(key) === name) return attributes[key];
  }
  return undefined;
}

/**
 * A streaming reader that holds the open element names and one text at a time.
 * A document that states half of its routes looks like one whose other half is
 * gone, so unlike the tolerant flow readers it never returns what it read
 * before an error.
 */
export function createXmlReader(handler: XmlHandler): XmlReader {
  const path: string[] = [];
  let text = "";
  // No error listener: saxes then throws at the first error.
  const parser = new SaxesParser({ position: false });
  parser.on("doctype", () => {
    throw new Error("XML DOCTYPE/entity declarations are not allowed");
  });
  parser.on("opentag", (tag) => {
    const name = stripXmlNamespace(tag.name);
    text = "";
    handler.open(name, tag.attributes as XmlAttributes, path);
    path.push(name);
  });
  const read = (chunk: string) => {
    text += chunk;
  };
  parser.on("text", read);
  parser.on("cdata", read);
  parser.on("closetag", (tag) => {
    path.pop();
    handler.close(stripXmlNamespace(tag.name), text.trim(), path);
    text = "";
  });
  return {
    write: (chunk) => {
      parser.write(chunk);
    },
    end: () => {
      parser.close();
    },
  };
}

/**
 * A decimal number as XML Schema writes one, or undefined for any other text:
 * `Number` also takes "" for 0 and "0x64" for 100.
 */
export function decimal(text: string | undefined): number | undefined {
  if (text === undefined || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
    return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * An instant that names its zone, in epoch milliseconds, or undefined. A date
 * the calendar lacks is none: `Date.parse` reads 30 February as 2 March.
 */
export function zonedTime(text: string | undefined): number | undefined {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(
      text ?? "",
    );
  if (!text || !m) return undefined;
  const [year, month, day, hour, minute, second, zoneHour, zoneMinute] = m.slice(1).map(Number);
  const local = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day, hour, minute, second));
  if (
    local.toISOString().slice(0, 19) !== text.slice(0, 19) ||
    (zoneHour || 0) > 14 ||
    (zoneMinute || 0) > 59
  )
    return undefined;
  return instantMs(text);
}

/**
 * Checks that a payload is the DATEX II v3 publication its reader is written
 * for; throws when it is another one or does not say.
 */
export function requirePublication(attributes: XmlAttributes, expected: string): void {
  const type = prefixedAttribute(attributes, "type")?.split(":").at(-1);
  if (type !== expected)
    throw new Error(`travel times: a ${type ?? "payload without a type"} is no ${expected}`);
  const version = attributes["modelBaseVersion"];
  if (version !== "3")
    throw new Error(`travel times: DATEX model version ${version ?? "(none)"} is not read`);
}
