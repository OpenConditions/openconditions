import { stripXmlNamespace } from "@openconditions/datex2";

export type XmlAttributes = Readonly<Record<string, string>>;

/** The DATEX II models the readers were written for, by the namespaces of their schemas. */
const DATEX_II = /^https?:\/\/datex2\.eu\/schema\/[123](?:[._/]|$)/;

/** The elements a publication is, in DATEX II v1 and v2, and in v3. */
const PUBLICATIONS: ReadonlySet<string> = new Set(["payloadPublication", "payload"]);

/** The value of an attribute whatever prefix the document gives it, such as `xsi:type`. */
export function prefixedAttribute(attributes: XmlAttributes, name: string): string | undefined {
  for (const key in attributes) {
    if (key !== name && stripXmlNamespace(key) === name) return attributes[key];
  }
  return undefined;
}

/** Which namespace each prefix stands for, as the elements of a document open and close. */
export class Namespaces {
  readonly #bindings: { prefix: string; uri: string; depth: number }[] = [];
  #depth = 0;

  get depth(): number {
    return this.#depth;
  }

  /** An element opened: the namespace of its name as written, undefined where it is in none. */
  open(name: string, attributes: XmlAttributes): string | undefined {
    this.#depth++;
    for (const key in attributes) {
      if (key !== "xmlns" && !key.startsWith("xmlns:")) continue;
      const prefix = key.slice("xmlns:".length);
      this.#bindings.push({ prefix, uri: attributes[key] ?? "", depth: this.#depth });
    }
    const at = name.indexOf(":");
    const prefix = at < 0 ? "" : name.slice(0, at);
    return this.#bindings.findLast((binding) => binding.prefix === prefix)?.uri || undefined;
  }

  /** The element opened last that is still open closed. */
  close(): void {
    while (this.#bindings.at(-1)?.depth === this.#depth) this.#bindings.pop();
    this.#depth--;
  }
}

/** Throws unless a name of that namespace is one of DATEX II's. */
export function requireDatex(name: string, uri: string | undefined): void {
  if (uri !== undefined && DATEX_II.test(uri)) return;
  throw new Error(`a ${name} of ${uri ?? "no namespace"} is none of DATEX II`);
}

/** What a document has to be before anything is taken from it. */
export interface Publication {
  /** The type its one or more publications state. */
  type: string;
  /** The elements that are its records. */
  records: ReadonlySet<string>;
}

/**
 * Holds a document to the publication its reader was written for. A reference
 * replaces the one accepted before it, and every later reading is placed by it,
 * so another publication, a name of another vocabulary or a part of a table
 * must not pass for a smaller one. The native reader has the same rules
 * (`importers/datex2-measured/src/publication.rs`).
 */
export class PublicationGuard {
  readonly #publication: Publication;
  readonly #namespaces = new Namespaces();
  /** The depth of the publication that is open. */
  #within: number | undefined;
  #seen = false;

  constructor(publication: Publication) {
    this.#publication = publication;
  }

  /** An element opened, its name as written. Throws where the document is not the expected one. */
  open(name: string, attributes: XmlAttributes): void {
    const uri = this.#namespaces.open(name, attributes);
    const local = stripXmlNamespace(name);
    const { type: expected, records } = this.#publication;
    if (this.#within === undefined && PUBLICATIONS.has(local)) {
      requireDatex(local, uri);
      const type = prefixedAttribute(attributes, "type");
      if (type === undefined || stripXmlNamespace(type) !== expected) {
        throw new Error(`a ${type ?? "publication without a type"} is no ${expected}`);
      }
      this.#within = this.#namespaces.depth;
      this.#seen = true;
    } else if (records.has(local)) {
      if (this.#within === undefined) throw new Error(`a ${local} outside a publication`);
      requireDatex(local, uri);
    }
  }

  close(): void {
    if (this.#within === this.#namespaces.depth) this.#within = undefined;
    this.#namespaces.close();
  }

  /** The document ended. Throws when it never had the publication. */
  finish(): void {
    if (!this.#seen) throw new Error(`the document has no ${this.#publication.type}`);
  }
}
