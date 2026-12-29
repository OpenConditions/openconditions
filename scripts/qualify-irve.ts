import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { guardedFetch } from "@openconditions/ingest-framework";
import { type IrveReport, qualifyIrve } from "../services/ingest/src/ops/qualify-irve.js";

/** Checks the French charging feed's files before a change of them: docs/irve-qualification.md. */
const USAGE =
  "usage: qualify-irve.ts --full-files [--baseline <report.json>] [--out <report.json>]";

const { values } = parseArgs({
  options: {
    "full-files": { type: "boolean", default: false },
    baseline: { type: "string" },
    out: { type: "string" },
  },
});
// Some 165 MB from public servers: never by accident.
if (!values["full-files"]) throw Error(USAGE);
const baseline =
  values.baseline === undefined
    ? undefined
    : (JSON.parse(readFileSync(values.baseline, "utf8")) as IrveReport);
const report = await qualifyIrve(guardedFetch(), baseline);
const text = `${JSON.stringify(report, null, 2)}\n`;
if (values.out !== undefined) writeFileSync(values.out, text);
process.stdout.write(text);
if (report.problems.length > 0) process.exitCode = 1;
