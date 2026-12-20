/**
 * Integration string-catalog parity gate.
 *
 * Ensures every OpenMapX integration under `integrations/*` keeps identical
 * keys, non-empty string values, and matching ICU `{placeholder}` names across
 * its English baseline (`strings/en.json`) and every translated locale.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function flattenStrings(value: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof entry === "string") {
      out.set(path, entry);
    } else if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      for (const [childKey, childValue] of flattenStrings(entry, path)) {
        out.set(childKey, childValue);
      }
    }
  }
  return out;
}

/** Extract top-level ICU placeholder variable names (`{count}`, `{name, number}`). */
export function extractPlaceholders(message: string): string[] {
  const names = new Set<string>();
  let depth = 0;
  let index = 0;
  while (index < message.length) {
    const ch = message[index];
    if (ch === "{") {
      depth += 1;
      if (depth === 1) {
        const rest = message.slice(index + 1);
        const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:[,}])/.exec(rest);
        if (match?.[1]) names.add(match[1]);
      }
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
    }
    index += 1;
  }
  return [...names].sort();
}

export function checkCatalogPair(
  catalogName: string,
  localeName: string,
  baseRaw: unknown,
  localeRaw: unknown,
): string[] {
  const issues: string[] = [];
  const base = flattenStrings(baseRaw);
  const target = flattenStrings(localeRaw);

  for (const [key, baseValue] of base) {
    if (baseValue.trim() === "") {
      issues.push(`${catalogName} [en] "${key}" is empty.`);
    }
    const targetValue = target.get(key);
    if (targetValue === undefined) {
      issues.push(`${catalogName} [${localeName}] missing key "${key}".`);
      continue;
    }
    if (targetValue.trim() === "") {
      issues.push(`${catalogName} [${localeName}] "${key}" is empty.`);
      continue;
    }
    const baseVars = extractPlaceholders(baseValue);
    const targetVars = extractPlaceholders(targetValue);
    if (baseVars.join(",") !== targetVars.join(",")) {
      issues.push(
        `${catalogName} [${localeName}] "${key}" placeholder mismatch: expected [${baseVars.join(", ")}], got [${targetVars.join(", ")}].`,
      );
    }
  }
  for (const key of target.keys()) {
    if (!base.has(key)) {
      issues.push(`${catalogName} [${localeName}] has extra key "${key}" not present in en.json.`);
    }
  }
  return issues;
}

export function checkIntegrationStrings(root: string = ROOT): {
  catalogs: number;
  issues: string[];
} {
  const integrationsDir = join(root, "integrations");
  if (!existsSync(integrationsDir)) return { catalogs: 0, issues: [] };
  const issues: string[] = [];
  let catalogs = 0;

  for (const entry of readdirSync(integrationsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const stringsDir = join(integrationsDir, entry.name, "strings");
    if (!existsSync(stringsDir)) continue;
    const enPath = join(stringsDir, "en.json");
    if (!existsSync(enPath)) {
      issues.push(`integrations/${entry.name}/strings/ is missing en.json.`);
      continue;
    }
    const base = JSON.parse(readFileSync(enPath, "utf8")) as unknown;
    const localeFiles = readdirSync(stringsDir)
      .filter((name) => name.endsWith(".json") && name !== "en.json")
      .sort();
    catalogs += 1;
    for (const file of localeFiles) {
      const locale = file.replace(/\.json$/, "");
      const target = JSON.parse(readFileSync(join(stringsDir, file), "utf8")) as unknown;
      issues.push(...checkCatalogPair(`integrations/${entry.name}`, locale, base, target));
    }
  }
  return { catalogs, issues };
}

function main(): void {
  const { catalogs, issues } = checkIntegrationStrings();
  if (issues.length > 0) {
    console.error(`Integration strings check failed (${issues.length} issue(s)):`);
    for (const issue of issues) console.error(`  - ${issue}`);
    console.error(
      "Fix: Keep every locale under integrations/*/strings/ in key and ICU placeholder parity with en.json.",
    );
    process.exitCode = 1;
    return;
  }
  console.log(`✓ integration strings check passed: ${catalogs} catalog(s)`);
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
