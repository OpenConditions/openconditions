import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { guardedFetch } from "@openconditions/ingest-framework";
import { type IrveReport, qualifyIrve } from "../services/ingest/src/ops/qualify-irve.js";

/** Checks the French charging feed's files, and an instance that serves them: docs/irve-qualification.md. */
const USAGE =
  "usage: qualify-irve.ts --full-files [--baseline <report.json>] [--instance <url>] [--out <report.json>]";

const { values } = parseArgs({
  options: {
    "full-files": { type: "boolean", default: false },
    baseline: { type: "string" },
    instance: { type: "string" },
    out: { type: "string" },
  },
});
// Some 165 MB from public servers: never by accident.
if (!values["full-files"]) throw Error(USAGE);
const report = await qualifyIrve({
  fetch: guardedFetch(),
  ...(values.baseline === undefined
    ? {}
    : { baseline: JSON.parse(readFileSync(values.baseline, "utf8")) as IrveReport }),
  ...(values.instance === undefined ? {} : { instance: values.instance }),
});
const text = `${JSON.stringify(report, null, 2)}\n`;
if (values.out !== undefined) writeFileSync(values.out, text);
process.stdout.write(text);
if (report.problems.length > 0) process.exitCode = 1;
