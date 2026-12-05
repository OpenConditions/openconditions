import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [bundle, exportName, ...manifests] = process.argv.slice(2);
const admission = (await import(pathToFileURL(bundle).href))[exportName];
if (typeof admission !== "function") throw Error("Missing actual admission export");
console.log(
  JSON.stringify(
    manifests.map((path) => ({
      path,
      problems: admission(JSON.parse(readFileSync(path, "utf8"))),
    })),
  ),
);
