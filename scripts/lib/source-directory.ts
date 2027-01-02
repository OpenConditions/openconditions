import { z } from "zod";

/**
 * The public source directory: what a reader may know of the sources the
 * catalogue reads, was asked to read or cannot read, made of the public atlas and
 * a reviewed list beside it. Nothing is listed because it is there: every source
 * of the atlas is included by name or withheld with a reason, and a field the
 * list below does not name never gets through. It holds no address data is
 * fetched from, no credential and nothing of any instance, and listing a source
 * neither approves nor installs it.
 */

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !/[<>{}\u2013\u2014\u00b7]|https?:/.test(value), {
      message: "plain text without markup, placeholders, addresses, dashes or middle dots",
    });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const SECRET_PARAMETER = /(?:key|token|secret|password|signature|auth|session)/i;

/** An address anyone may be sent to: public, and with nothing in it that lets anybody in. */
const publicUrl = z.url().refine(
  (value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.hostname.includes(".") &&
      !/^[\d.]+$|\.(?:local|internal|lan|home|test)$/.test(url.hostname) &&
      !/[{}$]/.test(value) &&
      ![...url.searchParams.keys()].some((name) => SECRET_PARAMETER.test(name))
    );
  },
  { message: "a public https address without a credential" },
);

const ACCESS = {
  open: "Open",
  optional_key: "Open, a key is optional",
  key: "Key or account",
  certificate: "Contract and certificate",
  unknown: "Not checked",
} as const;
const STATUS = {
  integrated: "Integrated",
  lead: "Lead only",
  unavailable: "Unavailable",
} as const;
type Access = keyof typeof ACCESS;

/** Everything a reader is shown of a source, and nothing else. */
const entrySchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  domain: z.string().regex(/^[a-z]+$/),
  name: text(120),
  publisher: text(160),
  /** ISO 3166 codes; empty for a source of no stated place. */
  coverage: z.array(z.string().regex(/^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/)),
  evidence: z.strictObject({ url: publicUrl, checkedAt: day }),
  access: z.enum(Object.keys(ACCESS) as [Access, ...Access[]]),
  status: z.enum(Object.keys(STATUS) as [keyof typeof STATUS, ...(keyof typeof STATUS)[]]),
  note: text(300).optional(),
});
export type DirectoryEntry = z.infer<typeof entrySchema>;

const { shape } = entrySchema;
const correctionSchema = z.strictObject({
  name: shape.name.optional(),
  publisher: shape.publisher.optional(),
  coverage: shape.coverage.optional(),
  evidence: shape.evidence.optional(),
  access: shape.access.optional(),
  note: shape.note,
});

/** What was decided about each source, kept by hand. */
const reviewSchema = z.strictObject({
  $comment: z.string().optional(),
  /** Sources of the atlas that are listed, each with what the atlas says wrongly or unclearly of it. */
  include: z.record(shape.id, correctionSchema),
  /** Sources of the atlas that are not, with why. */
  withhold: z.record(shape.id, z.string().min(1)),
  /** Sources nobody has integrated. */
  leads: z.record(shape.id, entrySchema.omit({ id: true, status: true })),
  /** Sources that were integrated, or looked at, and cannot be read any more. */
  unavailable: z.record(shape.id, entrySchema.omit({ id: true, status: true })),
  /** Sources that were listed and may be no more, with why; none of them comes back by itself. */
  removed: z.record(shape.id, z.string().min(1)),
});

/** The parts of an atlas feed the directory looks at. */
const feedSchema = z.object({
  id: z.string(),
  domain: z.string(),
  name: z.string(),
  attribution: z.string(),
  coverage: z.object({ countries: z.array(z.string()).optional() }),
  country: z.string().nullish(),
  terms: z.object({ url: z.string().optional(), reviewedAt: z.string().optional() }).optional(),
  evidence: z.object({ url: z.string() }).nullish(),
  endpoints: z.record(z.string(), z.unknown()),
  auth: z.looseObject({ kind: z.string() }).optional(),
  credentials: z.record(z.string(), z.object({ optional: z.boolean().optional() })).optional(),
  disabled: z.unknown().optional(),
  parentSourceId: z.string().optional(),
});
type AtlasFeed = z.infer<typeof feedSchema>;

/** The groups that hold addresses an operator sets, not an account. */
const SETTINGS = /^@overpass\./;

function accessOf({ auth, endpoints, credentials = {} }: AtlasFeed): Access {
  if (auth?.kind === "mtls") return "certificate";
  const named = [...JSON.stringify({ endpoints, auth }).matchAll(/\$\{([^}]+)\}/g)]
    .map(([, name = ""]) => name)
    .filter((name) => !SETTINGS.test(name));
  const authorized = auth !== undefined && auth.kind !== "none";
  const required =
    named.some((name) => credentials[name]?.optional !== true) ||
    (authorized && !Object.values(credentials).some(({ optional }) => optional === true));
  if (required) return "key";
  return named.length > 0 || authorized ? "optional_key" : "open";
}

/** The text without its tags; no `<` is left, whether or not a `>` closed it. */
const withoutTags = (value: string): string =>
  value
    .split("<")
    .map((part, i) => (i === 0 ? part : part.slice(part.indexOf(">") + 1)))
    .join("");

const plain = (value: string): string =>
  withoutTags(value)
    .replace(/\s*\(?\{year\}\)?/g, "")
    .replace(/\s*[\u2013\u2014]\s*/g, ", ")
    .replace(/\s*\u00b7\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();

/** The publisher a credit line begins with, without the licence and the addresses that follow. */
const publisherOf = (attribution: string): string =>
  plain(
    withoutTags(attribution)
      .replace(/^(?:Quelle|Datenquelle|Source|Fonte|Fuente):\s*/i, "")
      .split(/,?\s*\(?https?:|[,.]\s+(?:CC[ -]|Licen|Lizenz|Datenlizenz|ODbL|Modellicentie)/)[0] ??
      attribution,
  );

/** A contradiction between the atlas and the review, which the reviewer has to settle. */
export class DirectoryIssues extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`the source directory cannot be made:\n  ${issues.join("\n  ")}`);
  }
}

/**
 * The directory of `atlases` (each `atlas/<domain>.json` as it is) under `review`.
 * Throws {@link DirectoryIssues} while a source is undecided, decided twice or
 * named and not there, and where an entry holds what may not be shown.
 */
export function buildDirectory(atlases: readonly unknown[], review: unknown): DirectoryEntry[] {
  const { include, withhold, leads, unavailable, removed } = reviewSchema.parse(review);
  const issues: string[] = [];
  const feeds = new Map(
    atlases
      .flatMap((atlas) => z.object({ feeds: z.array(feedSchema) }).parse(atlas).feeds)
      // A registry is one source, however many feeds it lists.
      .filter(({ parentSourceId }) => parentSourceId === undefined)
      .map((feed) => [feed.id, feed]),
  );
  const decided = new Map<string, string>();
  for (const [list, ids] of Object.entries({ include, withhold, leads, unavailable, removed })) {
    for (const id of Object.keys(ids)) {
      const other = decided.get(id);
      if (other !== undefined) issues.push(`${id} is under ${other} and ${list}`);
      decided.set(id, list);
    }
  }
  for (const id of feeds.keys()) {
    const list = decided.get(id);
    if (list === undefined) issues.push(`${id} is undecided: include or withhold it`);
    else if (list === "leads") issues.push(`${id} is in the atlas and no lead any more`);
  }
  for (const id of [...Object.keys(include), ...Object.keys(withhold)]) {
    if (!feeds.has(id)) issues.push(`${id} is not in the atlas: take it out, or list it by hand`);
  }
  const drafts: Partial<Record<keyof DirectoryEntry, unknown>>[] = [
    ...Object.entries(include).flatMap(([id, correction]) => {
      const feed = feeds.get(id);
      if (feed === undefined) return [];
      const draft = {
        id,
        domain: feed.domain,
        name: plain(feed.name),
        publisher: publisherOf(feed.attribution),
        coverage: feed.coverage.countries ?? (feed.country ? [feed.country] : []),
        evidence: { url: feed.terms?.url ?? feed.evidence?.url, checkedAt: feed.terms?.reviewedAt },
        access: accessOf(feed),
        status: feed.disabled === undefined ? "integrated" : "unavailable",
      };
      return [{ ...draft, ...correction }];
    }),
    ...Object.entries(leads).map(([id, lead]) => ({ ...lead, id, status: "lead" })),
    ...Object.entries(unavailable).map(([id, gone]) => ({ ...gone, id, status: "unavailable" })),
  ];
  const entries = drafts.flatMap((draft) => {
    const entry = entrySchema.safeParse(draft);
    if (entry.success) return [entry.data];
    for (const { path, message } of entry.error.issues) {
      issues.push(`${String(draft.id)}: ${path.join(".")}: ${message}`);
    }
    return [];
  });
  if (issues.length > 0) throw new DirectoryIssues(issues.sort());
  return entries.sort((a, b) =>
    a.domain === b.domain ? (a.id < b.id ? -1 : 1) : a.domain < b.domain ? -1 : 1,
  );
}

const cell = (value: string) => value.replaceAll("\\", "\\\\").replaceAll("|", "\\|");

const placeOf = ({ coverage }: DirectoryEntry): string =>
  coverage.length === 0
    ? "Worldwide or not stated"
    : coverage.length > 8
      ? `${coverage.length} countries`
      : coverage.join(", ");

/** The entries as Markdown: one table for each domain. */
export function directoryMarkdown(entries: readonly DirectoryEntry[]): string {
  const domains = [...new Set(entries.map(({ domain }) => domain))];
  return domains
    .map((domain) => {
      const rows = entries
        .filter((entry) => entry.domain === domain)
        .map(({ id, name, publisher, evidence, access, status, note, ...entry }) => {
          const shown = [
            `${cell(name)}<br/>\`${id}\``,
            cell(publisher),
            placeOf({ id, name, publisher, evidence, access, status, ...entry }),
            ACCESS[access],
            `[${evidence.checkedAt}](${evidence.url.replaceAll("|", "%7C").replaceAll(")", "%29").replaceAll("(", "%28")})`,
            note === undefined ? STATUS[status] : `${STATUS[status]}. ${cell(note)}`,
          ];
          return `| ${shown.join(" | ")} |`;
        });
      const title = `${domain[0]?.toUpperCase()}${domain.slice(1)}`;
      return [
        `## ${title}`,
        "",
        "| Source | Publisher | Coverage | Access | Terms read | Status |",
        "| --- | --- | --- | --- | --- | --- |",
        ...rows,
      ].join("\n");
    })
    .join("\n\n");
}
