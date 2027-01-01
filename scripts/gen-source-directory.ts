import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";
import { REPO_ROOT } from "./lib/catalog-paths.js";
import { buildDirectory, DirectoryIssues, directoryMarkdown } from "./lib/source-directory.js";

/**
 * The tables of docs/source-directory.md, from the public atlas and the reviewed
 * list beside it. `--write` regenerates them; without it the script exits 1
 * when they are out of date or a source is undecided. It reads files alone, and
 * publishes nothing: that the site is built and released stays its own step.
 */

const DOC = "docs/source-directory.md";
const REVIEW = "atlas/directory/review.json";
const START = "<!-- generated:directory:start -->";
const END = "<!-- generated:directory:end -->";

export async function renderDirectory(root = REPO_ROOT): Promise<string> {
  const atlases = readdirSync(join(root, "atlas"))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(root, "atlas", name), "utf8")) as unknown);
  const review: unknown = JSON.parse(readFileSync(join(root, REVIEW), "utf8"));
  const doc = readFileSync(join(root, DOC), "utf8");
  const [start, end] = [doc.indexOf(START), doc.indexOf(END)];
  if (start < 0 || end < start) throw new Error(`${DOC} lacks the ${START} and ${END} markers`);
  const tables = directoryMarkdown(buildDirectory(atlases, review));
  const spliced = `${doc.slice(0, start + START.length)}\n\n${tables}\n\n${doc.slice(end)}`;
  const config = (await prettier.resolveConfig(join(root, DOC))) ?? {};
  return prettier.format(spliced, { ...config, parser: "markdown" });
}

async function main(): Promise<void> {
  const path = join(REPO_ROOT, DOC);
  const rendered = await renderDirectory();
  if (process.argv.includes("--write")) {
    writeFileSync(path, rendered);
    console.info(`✓ wrote ${DOC}`);
  } else if (readFileSync(path, "utf8") === rendered) {
    console.info(`✓ ${DOC} matches the atlas and its review`);
  } else {
    throw new Error(`${DOC} is out of date: run pnpm gen:directory and review the change`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof DirectoryIssues ? err.message : err);
    process.exitCode = 1;
  });
}
