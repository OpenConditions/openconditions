import { SaxesParser } from "saxes";

/** One element as its publisher sent it, by local name and namespace. */
export interface XmlElement {
  name: string;
  namespace: string;
  attributes: Readonly<Record<string, string>>;
  children: readonly XmlElement[];
  text: string;
}

/**
 * A publisher's own document, for the checks that hold a reader's word against
 * it. Throws unless it is UTF-8 and well formed to its end; a DTD is refused.
 */
export function readXml(body: Uint8Array): XmlElement {
  type Open = XmlElement & { children: XmlElement[] };
  const open: Open[] = [];
  let root: XmlElement | undefined;
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw new Error("a document type is not allowed");
  });
  parser.on("opentag", ({ local, uri, attributes }) => {
    const element: Open = {
      name: local,
      namespace: uri,
      attributes: Object.fromEntries(
        Object.values(attributes).map(({ name, value }) => [name, value]),
      ),
      children: [],
      text: "",
    };
    open.at(-1)?.children.push(element);
    root ??= element;
    open.push(element);
  });
  parser.on("closetag", () => void open.pop());
  const write = (text: string) => {
    const element = open.at(-1);
    if (element !== undefined) element.text += text;
  };
  parser.on("text", write);
  parser.on("cdata", write);
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(body)).close();
  if (root === undefined) throw new Error("a document without an element");
  return root;
}

/** The children of `parent` called `name` in its own namespace, or in the one given. */
export const childrenOf = (
  parent: XmlElement | undefined,
  name: string,
  namespace = parent?.namespace,
): XmlElement[] =>
  parent?.children.filter((child) => child.name === name && child.namespace === namespace) ?? [];

/** The one child called `name`; undefined where there is none, and a throw where there are several. */
export function childOf(
  parent: XmlElement | undefined,
  name: string,
  namespace?: string,
): XmlElement | undefined {
  const [child, ...more] = childrenOf(parent, name, namespace);
  if (more.length > 0) throw new Error(`more than one ${name}`);
  return child;
}
