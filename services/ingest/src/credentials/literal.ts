/**
 * Finds secrets written out in a feed definition. A definition is shown in
 * previews, kept in the decisions' record and exported; a credential is entered
 * apart and is none of these, so a definition names it and never holds it.
 */

/** The words a name that means a secret is made of, as `X-Api-Key`, `authenticationkey` or `access_token`. */
const SECRET_WORD =
  /^(?:key|token|secret|password|passwd|passphrase|pass|pwd|auth|authorization|authentication|signature|sig|credentials?|cookie|session|bearer)$/;
const SECRET_END =
  /(?:api|app|access|service|authentication|auth|subscription|client|consumer|private|account)key$|(?:token|secret|password|passwd)$/;

function meansSecret(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((word) => SECRET_WORD.test(word)) || SECRET_END.test(words.join(""));
}

/** Whether a text is written out rather than filled in from a credential. */
const literal = (value: string) => value.trim() !== "" && !value.includes("${");

/**
 * A run of characters no one chose: long, and going back and forth between small
 * letters, capitals and digits, which no name does for as long. A plain
 * hexadecimal id is none: publishers name their files so.
 */
function looksDrawn(text: string): boolean {
  const kinds = (word: string) =>
    word.replace(/[a-z]/g, "a").replace(/[A-Z]/g, "A").replace(/\d/g, "0");
  return text.split(/[^A-Za-z0-9]+/).some((word) => {
    const runs = kinds(word).match(/a+|A+|0+/g) ?? [];
    const all = new Set(runs.map((run) => run[0])).size === 3;
    return all && word.length >= 20 && runs.length >= word.length * 0.4;
  });
}

const PEM = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/;
/** `name=value`, `name: value` and `name="value"` in a body, whatever it is written in. */
const ASSIGNED = /([A-Za-z][\w-]*)["']?\s*[:=]\s*["']?([^"'&\s,;}<>]+)/g;

function inUrl(text: string): boolean {
  const [address = "", query = ""] = text.split("?", 2);
  const user = /^[a-z]+:\/\/([^/?#@]*)@/i.exec(address)?.[1];
  if (user !== undefined && literal(user)) return true;
  if (
    address
      .replace(/^[a-z]+:\/\/[^/]*/i, "")
      .split(/[/;,.]/)
      .some((s) => literal(s) && looksDrawn(s))
  ) {
    return true;
  }
  return query.split("&").some((pair) => {
    const at = pair.indexOf("=");
    const [name, value] = at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
    return literal(value) && (meansSecret(name) || looksDrawn(value));
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The fields an authentication names, whatever its kind. */
const authFields = (auth: unknown): Set<unknown> =>
  new Set(isRecord(auth) ? Object.values(auth) : []);

/**
 * Where a definition holds a secret, as `endpoints.main.headers.X-Api-Key`;
 * never what. Empty when it holds none.
 */
export function literalSecrets(definition: unknown): string[] {
  const found: string[] = [];
  const visit = (value: unknown, path: readonly string[]) => {
    if (Array.isArray(value)) {
      for (const [i, item] of value.entries()) visit(item, [...path, String(i)]);
      return;
    }
    if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) visit(item, [...path, key]);
      return;
    }
    if (typeof value !== "string" || !literal(value)) return;
    const name = path.at(-1) ?? "";
    const parent = path.at(-2);
    const holds =
      PEM.test(value) ||
      (parent === "headers" && (meansSecret(name) || value.split(/\s+/).some(looksDrawn))) ||
      (name === "body" &&
        [...value.matchAll(ASSIGNED)].some(
          ([, key = "", given = ""]) => literal(given) && (meansSecret(key) || looksDrawn(given)),
        )) ||
      (/^[a-z]+:\/\//i.test(value) && inUrl(value));
    if (holds) found.push(path.join("."));
  };
  visit(definition, []);
  if (isRecord(definition) && isRecord(definition["credentials"])) {
    const named = authFields(definition["auth"]);
    for (const [field, declared] of Object.entries(definition["credentials"])) {
      if (isRecord(declared) && declared["default"] !== undefined) {
        if (named.has(field) || meansSecret(field)) found.push(`credentials.${field}.default`);
      }
    }
  }
  return found;
}
