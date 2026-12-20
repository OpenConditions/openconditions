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

interface FlattenedCatalog {
  strings: Map<string, string>;
  invalidPaths: Set<string>;
}

function describeValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function flattenCatalog(
  value: unknown,
  catalogName: string,
  localeName: string,
  issues: string[],
): FlattenedCatalog {
  const strings = new Map<string, string>();
  const invalidPaths = new Set<string>();

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push(
      `${catalogName} [${localeName}] catalog root must be an object, got ${describeValueType(value)}.`,
    );
    return { strings, invalidPaths };
  }

  const walk = (entry: unknown, path: string): void => {
    if (typeof entry === "string") {
      strings.set(path, entry);
      return;
    }
    if (Array.isArray(entry)) {
      if (entry.length === 0) {
        invalidPaths.add(path);
        issues.push(`${catalogName} [${localeName}] "${path}" must not be an empty array.`);
        return;
      }
      for (let i = 0; i < entry.length; i++) {
        walk(entry[i], `${path}[${i}]`);
      }
      return;
    }
    if (entry !== null && typeof entry === "object") {
      for (const [key, child] of Object.entries(entry as Record<string, unknown>)) {
        walk(child, path ? `${path}.${key}` : key);
      }
      return;
    }
    invalidPaths.add(path);
    issues.push(
      `${catalogName} [${localeName}] "${path}" must be a string, got ${describeValueType(entry)}.`,
    );
  };

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    walk(entry, key);
  }

  return { strings, invalidPaths };
}

const ICU_BRANCH_TYPES = new Set(["plural", "select", "selectordinal"]);

function skipWhitespace(message: string, index: number): number {
  let i = index;
  while (i < message.length && /\s/.test(message[i] ?? "")) i += 1;
  return i;
}

function skipQuotedLiteral(message: string, index: number): number {
  // Assumes message[index] === "'" and message[index + 1] is the first quoted char.
  let i = index + 2;
  while (i < message.length) {
    if (message[i] === "'") {
      if (message[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return i;
}

function skipSimpleArgumentBody(message: string, index: number): number {
  let i = index;
  let depth = 1;
  while (i < message.length && depth > 0) {
    const ch = message[i];
    if (ch === "'") {
      const next = message[i + 1];
      if (next === "'") {
        i += 2;
        continue;
      }
      if (next === "{" || next === "}") {
        i = skipQuotedLiteral(message, i);
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return i;
}

function parseIcuMessage(
  message: string,
  startIndex: number,
  inPlural: boolean,
  stopAtCloseBrace: boolean,
  names: Set<string>,
): number {
  let i = startIndex;
  while (i < message.length) {
    const ch = message[i];
    if (ch === "'") {
      const next = message[i + 1];
      if (next === "'") {
        i += 2;
        continue;
      }
      if (next === "{" || next === "}" || (inPlural && next === "#")) {
        i = skipQuotedLiteral(message, i);
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "}" && stopAtCloseBrace) {
      return i + 1;
    }
    if (ch !== "{") {
      i += 1;
      continue;
    }

    // Parse ICU argument starting after `{` (Unicode-aware arg names and numeric indices).
    i = skipWhitespace(message, i + 1);
    const nameMatch = /^[^\s,{}#'"]+/u.exec(message.slice(i));
    if (!nameMatch) {
      i = skipSimpleArgumentBody(message, i);
      continue;
    }
    names.add(nameMatch[0]);
    i = skipWhitespace(message, i + nameMatch[0].length);

    if (message[i] === "}") {
      i += 1;
      continue;
    }
    if (message[i] !== ",") {
      i = skipSimpleArgumentBody(message, i);
      continue;
    }

    // Argument has a format type after `,`.
    i = skipWhitespace(message, i + 1);
    const typeMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(message.slice(i));
    const argType = typeMatch?.[0];
    if (!argType || !ICU_BRANCH_TYPES.has(argType)) {
      i = skipSimpleArgumentBody(message, i);
      continue;
    }
    i = skipWhitespace(message, i + argType.length);
    if (message[i] !== ",") {
      i = skipSimpleArgumentBody(message, i);
      continue;
    }
    i += 1;

    // Parse plural / select / selectordinal cases until closing `}`.
    const branchIsPlural = argType === "plural" || argType === "selectordinal";
    while (i < message.length) {
      i = skipWhitespace(message, i);
      if (i >= message.length) break;
      if (message[i] === "}") {
        i += 1;
        break;
      }
      if (branchIsPlural) {
        const offsetMatch = /^offset:\s*-?\d+/.exec(message.slice(i));
        if (offsetMatch) {
          i += offsetMatch[0].length;
          continue;
        }
      }
      const selectorStart = i;
      while (i < message.length && !/[\s{}]/.test(message[i] ?? "")) i += 1;
      if (i === selectorStart) {
        i += 1;
        continue;
      }
      i = skipWhitespace(message, i);
      if (message[i] === "{") {
        i = parseIcuMessage(message, i + 1, branchIsPlural, true, names);
      } else {
        i = skipSimpleArgumentBody(message, i);
        break;
      }
    }
  }
  return i;
}

/**
 * Extract all ICU placeholder variable names recursively, including variables
 * referenced inside `plural`, `select`, and `selectordinal` branches.
 */
export function extractPlaceholders(message: string): string[] {
  const names = new Set<string>();
  parseIcuMessage(message, 0, false, false, names);
  return [...names].sort();
}

export function checkCatalogPair(
  catalogName: string,
  localeName: string,
  baseRaw: unknown,
  localeRaw: unknown,
): string[] {
  const issues: string[] = [];
  const base = flattenCatalog(baseRaw, catalogName, "en", issues);
  const target = flattenCatalog(localeRaw, catalogName, localeName, issues);

  for (const [key, baseValue] of base.strings) {
    if (baseValue.trim() === "") {
      issues.push(`${catalogName} [en] "${key}" is empty.`);
    }
    const targetValue = target.strings.get(key);
    if (targetValue === undefined) {
      if (!target.invalidPaths.has(key)) {
        issues.push(`${catalogName} [${localeName}] missing key "${key}".`);
      }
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
  for (const key of target.strings.keys()) {
    if (!base.strings.has(key) && !base.invalidPaths.has(key)) {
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
    if (localeFiles.length === 0) {
      const baseCatalog = flattenCatalog(base, `integrations/${entry.name}`, "en", issues);
      for (const [key, value] of baseCatalog.strings) {
        if (value.trim() === "") {
          issues.push(`integrations/${entry.name} [en] "${key}" is empty.`);
        }
      }
      continue;
    }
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
