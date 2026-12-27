import { XMLBuilder } from "fast-xml-parser";

/**
 * Any code point outside the XML 1.0 `Char` production: C0 controls other
 * than tab, line feed and carriage return, unpaired surrogates, U+FFFE and
 * U+FFFF. A character reference cannot carry them either, so they cannot be
 * escaped. Discouraged but legal characters such as U+007F–U+009F stay.
 */
const NOT_XML_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

/** Replaces each character XML 1.0 cannot represent with U+FFFD. */
export function xmlChars(value: string): string {
  return value.replace(NOT_XML_CHAR, "\uFFFD");
}

/** A root or split XML ID component. Keep literal separators, escapes and
 * attribute whitespace distinct, independent of the other records in a poll. */
export function xmlIdPart(value: string): string {
  return value
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/\t/g, "%09")
    .replace(/\n/g, "%0A")
    .replace(/\r/g, "%0D")
    .replace(NOT_XML_CHAR, (ch) => `%u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const sanitize = (_name: string, value: unknown) =>
  typeof value === "string" ? xmlChars(value) : value;

const builder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  format: true,
  suppressEmptyNode: true,
  // The builder's default writes an attribute whose value is "true" as a bare
  // name (`forecast`), which is HTML, not XML: keep every value.
  suppressBooleanAttributes: false,
  tagValueProcessor: sanitize,
  attributeValueProcessor: sanitize,
});

/**
 * Serializes a fast-xml-parser object tree (`@_` attributes, `#text` content)
 * as a UTF-8 XML 1.0 document. Every element text and attribute value is
 * limited to XML characters, so source text cannot make the document malformed.
 */
export function buildXmlDocument(doc: Record<string, unknown>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(doc)}`;
}
