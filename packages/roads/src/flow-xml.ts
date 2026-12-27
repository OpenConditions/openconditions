import { isXmlObject, parseXmlDocument, type XmlObject } from "@openconditions/datex2";

/** Validated publication or bare record. Empty wrappers are valid empty cycles. */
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
): XmlObject | undefined {
  let doc: XmlObject;
  try {
    doc = parseXmlDocument(input, {
      removeNSPrefix: true,
      ignoreAttributes,
      isArray: (name) => name === record || nestedArrays?.includes(name) === true,
    });
  } catch {
    return undefined;
  }
  const root = doc[wrapper];
  if (root === "") return {};
  if (isXmlObject(root)) return root;
  if (Object.hasOwn(doc, record) || (container && Object.hasOwn(doc, container))) return doc;
  return undefined;
}
