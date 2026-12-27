import { stripXmlNamespace, type XmlObject } from "./xml.js";

export function localKey(node: XmlObject, name: string, prefix = ""): string | undefined {
  if (`${prefix}${name}` in node) return `${prefix}${name}`;
  for (const key of Object.keys(node)) {
    if (!key.startsWith(prefix)) continue;
    if (prefix === "" && key.startsWith("@_")) continue;
    if (stripXmlNamespace(key.slice(prefix.length)) === name) return key;
  }
  return undefined;
}

export function xmlBoolean(raw: string | undefined): boolean | undefined {
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return undefined;
}
