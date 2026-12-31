import type { OperationArguments } from "@openconditions/ingest-framework/importer";
import type { OcpiModule } from "../auxiliary.js";
import { isRecord } from "./raw.js";

/** The `data` of an OCPI answer that says it succeeded. */
function dataOf(body: Buffer): unknown {
  const doc: unknown = JSON.parse(body.toString("utf8"));
  if (!isRecord(doc)) throw new Error("OCPI: the answer is no envelope");
  const code = doc["status_code"];
  if (typeof code !== "number" || code < 1000 || code >= 2000) {
    throw new Error(`OCPI: the party answered with status ${String(code)}`);
  }
  return doc["data"];
}

/** The versions a party lists, each with the address of its details. */
export function readOcpiVersions(body: Buffer): { version: string; url: string }[] {
  const data = dataOf(body);
  if (!Array.isArray(data)) throw new Error("OCPI: no list of versions");
  return data.map((entry) => {
    if (!isRecord(entry)) throw new Error("OCPI: a version is no object");
    return { version: String(entry["version"]), url: String(entry["url"]) };
  });
}

/** The modules of the version that was asked for; the details of another are refused. */
export function readOcpiModules(body: Buffer, { version }: OperationArguments): OcpiModule[] {
  const data = dataOf(body);
  if (!isRecord(data) || !Array.isArray(data["endpoints"])) {
    throw new Error("OCPI: no list of modules");
  }
  if (data["version"] !== version) {
    throw new Error(`OCPI: the details are of version ${String(data["version"])}, not ${version}`);
  }
  return data["endpoints"].map((entry) => {
    if (!isRecord(entry)) throw new Error("OCPI: a module is no object");
    const { identifier, role, url } = entry;
    return {
      identifier: String(identifier),
      ...(role === "SENDER" || role === "RECEIVER" ? { role } : {}),
      url: String(url),
    };
  });
}
