import { stripXmlNamespace } from "@openconditions/datex2";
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

/** A decimal number, or undefined when the text is anything else (an empty text is no zero). */
export function decimal(text: string | undefined): number | undefined {
  if (text === undefined || text === "") return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}
