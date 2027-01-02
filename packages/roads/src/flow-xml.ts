import { isXmlObject, parseXmlDocument, type XmlObject } from "@openconditions/datex2";

/** The publication or the bare record a document holds, throwing where it has neither. An empty wrapper is an empty cycle. */
export function readFlowXml(
  input: string | Buffer,
  {
    wrapper,
    record,
    nestedArrays,
    container,
    ignoreAttributes,
  }: {
    wrapper: string;
    record: string;
    nestedArrays?: readonly string[];
    container?: string;
    ignoreAttributes: boolean;
  },
): XmlObject {
  const doc = parseXmlDocument(input, {
    removeNSPrefix: true,
    ignoreAttributes,
    isArray: (name) => name === record || nestedArrays?.includes(name) === true,
  });
  const root = doc[wrapper];
  if (root === "") return {};
  if (isXmlObject(root)) return root;
  if (Object.hasOwn(doc, record) || (container && Object.hasOwn(doc, container))) return doc;
  throw new Error(`the document has neither ${wrapper} nor ${record}`);
}
