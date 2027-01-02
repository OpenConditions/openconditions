import { ACCESS_MODES, AttributionPolicy, SOURCE_TIERS } from "@openconditions/model";
import { type ZodRawShape, z } from "zod";
import { addressIssue, endpointAddressIssue } from "./address.js";
import { FEED_QUALIFIER, FEED_TOKEN } from "./ids.js";
import { MAX_UTC_MINUTES_BACK } from "./templates.js";

/**
 * Where a record states its own id: a dotted path, or several where the id is
 * unique only together with them, as one of OCPI is with its country and party.
 */
const idPathSchema = z.union([z.string().min(1), z.array(z.string().min(1)).nonempty()]);

const RAW_RETENTION_CLASSES = ["situation", "observation", "reference", "none"] as const;

const FIELD_NAME = /^[a-z][a-z0-9_]*$/;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** An address that is written out, to ask or to link to; see {@link addressIssue}. */
const address = z
  .string()
  .superRefine((value, ctx) => {
    const message = addressIssue(value);
    if (message !== undefined) ctx.addIssue({ code: "custom", message });
  })
  // After it, since this one trims what it is given.
  .url();

/** Per-key credential-acquisition guide (rendered in the admin panel). */
export const credentialSetupSchema = z
  .object({
    url: address.optional(),
    urlLabel: z.string().optional(),
    steps: z.array(z.string()).optional(),
    cost: z.string().optional(),
    notes: z.string().optional(),
    email: z
      .object({ to: z.string(), subject: z.string().optional(), body: z.string().optional() })
      .strict()
      .optional(),
  })
  .strict();

export const credentialFieldSchema = z
  .object({
    title: z.string().min(1),
    description: z.string().optional(),
    setup: credentialSetupSchema.optional(),
    optional: z.boolean().optional(),
    default: z.string().optional(),
  })
  .strict();

/** A field of the feed (`api_key`) or a shared field (`@group.field`). */
const credentialRef = z
  .string()
  .regex(/^(@[a-z0-9]+(-[a-z0-9]+)*\.)?[a-z][a-z0-9_]*$/, "credential reference");

/**
 * The feed auth union as data. Discriminating on `kind` makes an unknown kind,
 * or a variant missing a credential, fail to parse. Every credential value is a
 * reference to a declared field, never an env var name.
 */
export const feedAuthSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("query-key"), param: z.string(), credential: credentialRef }).strict(),
  z
    .object({
      kind: z.literal("header-key"),
      header: z.string(),
      credential: credentialRef,
      valuePrefix: z.string().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("basic"), user: credentialRef, password: credentialRef }).strict(),
  z.object({ kind: z.literal("bearer"), credential: credentialRef }).strict(),
  z
    .object({
      kind: z.literal("oauth2-client-credentials"),
      tokenUrl: address,
      clientId: credentialRef,
      clientSecret: credentialRef,
      scope: z.string().optional(),
    })
    .strict(),
  /**
   * An account's OAuth2 grant, obtained once by the operator's login
   * (authorization code with PKCE) and kept alive by refreshing: the tokens
   * are state in the database, not configuration. `clientId` names the
   * field holding the public client's id; its owner (the shared group, else
   * the feed) names the grant. `refreshTokenTtlSec` is how long the provider
   * honours a refresh token.
   */
  z
    .object({
      kind: z.literal("oauth2-authorization-code"),
      authorizeUrl: address,
      tokenUrl: address,
      redirectUri: address,
      clientId: credentialRef,
      scope: z.string().optional(),
      responseMode: z.enum(["query", "fragment"]).optional(),
      refreshTokenTtlSec: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("mtls"),
      cert: credentialRef,
      key: credentialRef,
      ca: credentialRef.optional(),
    })
    .strict(),
]);

/** The capturing groups of a pattern, or undefined when it is no regular expression. */
function patternGroups(pattern: string): number | undefined {
  try {
    // Check the raw expression first so a trailing escape cannot consume the added pipe.
    new RegExp(pattern);
    // An alternative that matches the empty string reports every group.
    return (new RegExp(`${pattern}|`).exec("")?.length ?? 1) - 1;
  } catch {
    return undefined;
  }
}

/** Every `{utcDate…}` placeholder a request text writes is `{utcDate}` or `{utcDate-1}` … `{utcDate-7}`. */
function utcDatePlaceholdersValid(text: string): boolean {
  return [...text.matchAll(/\{utcDate[^}]*\}/g)].every((m) => /^\{utcDate(-[1-7])?\}$/.test(m[0]));
}

/** Every `{utcMinute…}` placeholder a request text writes is `{utcMinute}` or `{utcMinute-1}` … `{utcMinute-1440}`. */
function utcMinutePlaceholdersValid(text: string): boolean {
  return [...text.matchAll(/\{utcMinute[^}]*\}/g)].every((m) => {
    const back = /^\{utcMinute(?:-([1-9]\d{0,3}))?\}$/.exec(m[0]);
    return back !== null && Number(back[1] ?? 0) <= MAX_UTC_MINUTES_BACK;
  });
}

/**
 * A per-item endpoint: fetched once per item read from another role's payload.
 * Items are listed by `records` and `field` in a JSON payload (`pattern`
 * keeping the matching values, its group the item) or walked through
 * directory listings by `links`, one pattern per level.
 */
const eachSchema = z
  .object({
    role: z.string().min(1),
    records: z.string().min(1).optional(),
    field: z.string().min(1).optional(),
    pattern: z.string().min(1).optional(),
    links: z.array(z.string().min(1)).nonempty().optional(),
    keepSec: z.number().int().positive().optional(),
    /** Revalidates unchanged terminal links only when the listing supplies version metadata. */
    revalidateSec: z.number().int().positive().optional(),
    maxItems: z.number().int().positive().max(10000).optional(),
  })
  .strict()
  .superRefine((each, ctx) => {
    const listed = each.records !== undefined || each.field !== undefined;
    if (listed === (each.links !== undefined)) {
      ctx.addIssue({ code: "custom", message: "each needs exactly one of records+field or links" });
    }
    if (listed && (each.revalidateSec !== undefined || each.maxItems !== undefined)) {
      ctx.addIssue({ code: "custom", message: "revalidateSec and maxItems apply only to links" });
    }
    if (listed && (each.records === undefined || each.field === undefined)) {
      ctx.addIssue({ code: "custom", message: "each needs both records and field" });
    }
    if (each.links !== undefined) {
      for (const field of ["pattern", "keepSec"] as const) {
        if (each[field] !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: `${field} applies to records, not links`,
          });
        }
      }
    }
    if (each.pattern !== undefined && !((patternGroups(each.pattern) ?? 0) >= 1)) {
      ctx.addIssue({
        code: "custom",
        path: ["pattern"],
        message: "pattern must be a regular expression with a group",
      });
    }
    for (const [i, link] of (each.links ?? []).entries()) {
      if (!((patternGroups(link) ?? 0) >= 1)) {
        ctx.addIssue({
          code: "custom",
          path: ["links", i],
          message: "a links pattern must be a regular expression with a group",
        });
      }
    }
  });

/** The fields of a feed's own terms; see `FeedTerms`. */
const termsShape = {
  url: address.optional(),
  reviewedAt: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
  /**
   * Changed by hand when what a feed may be used or contacted for changes
   * and nothing else the catalogue states does: terms rewritten at the same
   * URL, or another dataset behind the same address. Operators then review
   * the feed again.
   */
  revision: z.string().min(1).optional(),
  note: z.string().min(1).optional(),
  notice: z.string().min(1).optional(),
  display: z.boolean().nullable().optional(),
  redistribution: z.boolean().nullable().optional(),
  derivedRedistribution: z.boolean().nullable().optional(),
  commercialUse: z.boolean().nullable().optional(),
  attributionRequired: z.boolean().nullable().optional(),
  changeNotice: z.boolean().nullable().optional(),
  retention: z.boolean().nullable().optional(),
};

type StatedTerms = { url?: string; reviewedAt?: string; note?: string; notice?: string };
const TERMS_NEED_BASIS = { message: "terms need a url, a note or a notice" };
const statesBasis = (t: StatedTerms) =>
  t.url !== undefined || t.note !== undefined || t.notice !== undefined;
const REVIEW_NEEDS_URL = { message: "a review date needs the url of the statement it reviewed" };
const datesStatement = (t: StatedTerms) => t.reviewedAt === undefined || t.url !== undefined;

/** A feed's own terms; see `FeedTerms`. */
export const feedTermsSchema = z
  .strictObject(termsShape)
  .refine(statesBasis, TERMS_NEED_BASIS)
  .refine(datesStatement, REVIEW_NEEDS_URL);

/** One endpoint's terms where they differ from its feed's; see `ResourceTerms`. */
const resourceTermsSchema = z
  .strictObject({ license: z.string().min(1).optional(), ...termsShape })
  .refine(statesBasis, TERMS_NEED_BASIS)
  .refine(datesStatement, REVIEW_NEEDS_URL);

export const endpointSchema = z
  .object({
    url: z.string().min(1).optional(),
    urls: z.array(z.string().min(1)).nonempty().optional(),
    reference: z
      .object({
        kind: z.literal("mobilithek"),
        offerId: z.string().min(1),
        fileNamePrefix: z.string().min(1),
      })
      .strict()
      .optional(),
    expand: z.string().min(1).optional(),
    fanout: z.enum(["all", "tolerant"]).optional(),
    method: z.enum(["GET", "POST"]).optional(),
    body: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    geofa: z
      .object({
        /** Publish observed inventory without withdrawing absent facilities. */
        nonWithdrawing: z.literal(true).optional(),
        pageSize: z.union([z.literal(500), z.literal(2000)]).optional(),
        qualification: z
          .object({
            count: z.number().int().nonnegative().max(49000),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    pagination: z
      .union([
        z
          .object({
            /** ArcGIS exceededTransferLimit continuation with monotonic OBJECTID validation. */
            arcgis: z.literal(true).optional(),
            skipParam: z.string(),
            pageSize: z.number().int().positive(),
            mode: z.enum(["offset", "page"]).optional(),
            firstPage: z.number().int().nonnegative().optional(),
            recordsPath: z.string().optional(),
            maxPages: z.number().int().positive().optional(),
            /**
             * The JSON is converted from XML (data.go.kr): a list of one is the
             * item itself, and an empty list is absent or `""`.
             */
            xmlLists: z.literal(true).optional(),
            /** Where each record states its own id, by which a repeated one is told; else the whole record. */
            idPath: idPathSchema.optional(),
            /** Where a page states how many records the whole list holds, which must have arrived. */
            totalPath: z.string().min(1).optional(),
          })
          .strict()
          .refine((p) => p.firstPage === undefined || p.mode === "page", {
            path: ["firstPage"],
            message: "firstPage applies to page mode only",
          }),
        /**
         * Each page names the next: the `Link` header's `rel="next"` target
         * (OCPI 2.2.1/2.3.0 transport, RFC 8288), or the URL at `nextPath` in
         * the body, with every query parameter but `offset`, `limit` and
         * `page` as the feed asks for it. A page naming none is the last. The
         * total the publisher reports (`X-Total-Count`, or the number at
         * `totalPath`) must have arrived by then, each record once.
         */
        z
          .object({
            mode: z.literal("link"),
            recordsPath: z.string().optional(),
            maxPages: z.number().int().positive().optional(),
            nextPath: z.string().min(1).optional(),
            totalPath: z.string().min(1).optional(),
            /** As for counted pages: where each record states its own id. */
            idPath: idPathSchema.optional(),
          })
          .strict(),
        /**
         * The server answers the records it received since the time in the
         * query parameter `param`, oldest first and at most `pageSize`, and
         * does not say when it left some out. A full page is followed by one
         * asked for since a minute before the latest time at `timePath` among
         * its records, when each happened; a page that is not full is the last.
         */
        z
          .object({
            mode: z.literal("since"),
            param: z.string().min(1),
            timePath: z.string().min(1),
            pageSize: z.number().int().positive(),
            recordsPath: z.string().optional(),
            maxPages: z.number().int().positive().optional(),
          })
          .strict(),
      ])
      .optional(),
    follow: z
      .object({ path: z.string().min(1).optional(), pattern: z.string().min(1).optional() })
      .strict()
      .refine((f) => (f.path === undefined) !== (f.pattern === undefined), {
        message: "follow needs exactly one of path or pattern",
      })
      .refine(
        (f) => {
          if (f.pattern === undefined) return true;
          try {
            new RegExp(f.pattern);
            return true;
          } catch {
            return false;
          }
        },
        { path: ["pattern"], message: "pattern is not a valid regular expression" },
      )
      .optional(),
    /** Fetched once per item of another role's payload; the `url` names it as `{item}`. */
    each: eachSchema.optional(),
    /**
     * The plan by which the format's reader acquires the role, where the format
     * has one for some of its feeds alone. The host still makes every request.
     */
    plan: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .optional(),
    /**
     * The response is a zip archive: the role's payloads are its entries whose
     * name matches `entries` (all without it), in name order, at most
     * `maxEntries` of them listed.
     */
    unzip: z
      .object({
        entries: z
          .string()
          .min(1)
          .refine((p) => patternGroups(p) !== undefined, {
            message: "entries is not a valid regular expression",
          })
          .optional(),
        maxEntries: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    impersonate: z.boolean().optional(),
    gzip: z.boolean().optional(),
    decoder: z.string().min(1).optional(),
    cadenceSec: z.number().int().positive(),
    /**
     * This resource's terms, where they differ from the feed's. The feed's
     * records come from all its endpoints together, so its rights are what
     * every one of them grants, with the duties of each.
     */
    terms: resourceTermsSchema.optional(),
    /**
     * A held answer of this role (the role's, or one URL's of a tolerant
     * `urls` role) older than this never stands in for a failed request: data
     * the publisher allows to be shown only while recent is never published
     * from an old copy. Unset, a held answer stands in at any age.
     */
    maxPayloadAgeSec: z.number().int().positive().optional(),
    /** Tighter response-byte and full-body deadline caps; never enlarge operator egress limits. */
    budget: z
      .strictObject({
        maxBytes: z.number().int().positive().max(536870912),
        deadlineSec: z.number().positive().max(900),
      })
      .optional(),
    /**
     * Seconds a request to this endpoint may take, body included, for a
     * publisher slower than the operator's `OPENCONDITIONS_FETCH_TIMEOUT_MS`
     * (60 s by default) allows. It lengthens that limit and never shortens it.
     */
    maxResponseBytes: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024)
      .optional(),
    timeoutSec: z.number().int().positive().max(900).optional(),
    /**
     * A role of changes that asks for those since its previous answer: each
     * request adds the query parameter `param`, the ISO instant of that
     * answer's poll (or of its snapshot's, before it has one) less a minute,
     * so no change falls between two answers.
     */
    changesSince: z
      .object({ param: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.plan !== undefined) {
      if (
        e.url === undefined ||
        e.urls ||
        e.each ||
        e.follow ||
        e.pagination ||
        e.unzip ||
        e.expand ||
        e.fanout
      )
        ctx.addIssue({
          code: "custom",
          message: "plan requires a url and no other acquisition mode",
        });
    }
    if (e.each) {
      if (e.url === undefined || !e.url.includes("{item}")) {
        ctx.addIssue({
          code: "custom",
          path: ["each"],
          message: "each needs a url that contains {item}",
        });
      }
      // A walked item is a URL found in a listing, fetched as found.
      if (e.each.links !== undefined && e.url !== "{item}") {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "each with links needs the url {item}",
        });
      }
      for (const field of ["urls", "expand", "follow", "pagination", "unzip"] as const) {
        if (e[field] !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: `each cannot be combined with ${field}`,
          });
        }
      }
    }
    if (e.unzip && e.pagination) {
      ctx.addIssue({ code: "custom", path: ["unzip"], message: "unzip cannot be paginated" });
    }
    if (e.pagination?.mode === "since") {
      const { param } = e.pagination;
      const from = (url: string) => URL.parse(url)?.searchParams.get(param);
      if (![e.url, ...(e.urls ?? [])].every((url) => url === undefined || from(url))) {
        ctx.addIssue({
          code: "custom",
          path: ["pagination", "param"],
          message: `since pagination needs a url with the time to start from in ${param}`,
        });
      }
    }
    for (const url of [e.url, ...(e.urls ?? [])]) {
      // A walked item is the address of a link, below the listing that names it.
      const walked = e.each?.links !== undefined && url === "{item}";
      const issue = url === undefined || walked ? undefined : endpointAddressIssue(url);
      if (issue !== undefined) ctx.addIssue({ code: "custom", message: issue });
      if (url !== undefined && !utcDatePlaceholdersValid(url)) {
        ctx.addIssue({
          code: "custom",
          message: "a date placeholder is {utcDate} or {utcDate-1} to {utcDate-7}",
        });
      }
      if (url !== undefined && !utcMinutePlaceholdersValid(url)) {
        ctx.addIssue({
          code: "custom",
          message: `a minute placeholder is {utcMinute} or {utcMinute-1} to {utcMinute-${MAX_UTC_MINUTES_BACK}}`,
        });
      }
    }
    const sources = [e.url, e.urls, e.reference].filter((s) => s !== undefined).length;
    if (sources !== 1) {
      ctx.addIssue({
        code: "custom",
        message: "exactly one of url, urls or reference is required",
      });
    }
    if (e.reference && !e.decoder) {
      ctx.addIssue({ code: "custom", path: ["decoder"], message: "reference requires a decoder" });
    }
    if (e.reference && e.headers) {
      // They could hold a credential, and the definition names no host they would go to.
      ctx.addIssue({ code: "custom", path: ["headers"], message: "reference takes no headers" });
    }
    if (e.fanout && !e.urls && !e.expand && !e.each) {
      ctx.addIssue({ code: "custom", path: ["fanout"], message: "fanout requires urls or expand" });
    }
    if (e.follow && e.pagination) {
      ctx.addIssue({ code: "custom", path: ["follow"], message: "follow cannot be paginated" });
    }
    if (e.impersonate) {
      const urls = e.url !== undefined ? [e.url] : (e.urls ?? []);
      if (e.reference || urls.length === 0 || !urls.every((u) => u.startsWith("https://"))) {
        ctx.addIssue({
          code: "custom",
          path: ["impersonate"],
          message: "impersonate requires https URLs",
        });
      }
    }
  });

/**
 * Raw per-field shape of a feed. Exported as a shape (not just the built schema)
 * so a domain can spread it into its own `.strict()` superset without losing
 * strictness.
 */
export const feedBaseShape = {
  subdivision: z
    .string()
    .regex(FEED_TOKEN, "lower-case alphanumeric slug (ISO 3166-2 or city slug)")
    .optional(),
  operator: z.string().regex(FEED_TOKEN, "lower-case alphanumeric slug"),
  qualifier: z.string().regex(FEED_QUALIFIER, "lower-case dash-joined slug").optional(),
  product: z.string().regex(FEED_TOKEN, "lower-case alphanumeric slug"),
  name: z.string().min(1),
  format: z.string().min(1),
  tier: z.enum(SOURCE_TIERS),
  endpoints: z
    .record(z.string().regex(FIELD_NAME, "lower-case role name"), endpointSchema)
    .refine((e) => Object.keys(e).length >= 1, { message: "at least one endpoint is required" }),
  credentials: z
    .record(z.string().regex(FIELD_NAME, "lower-case field name"), credentialFieldSchema)
    .optional(),
  auth: feedAuthSchema.optional(),
  catalog: z
    .object({
      resolver: z.string().min(1),
      filter: z.record(z.string(), z.unknown()).optional(),
      approvedChildren: z.array(z.string().min(1)).optional(),
    })
    .strict()
    .optional(),
  snapshot: z
    .object({
      completeness: z.enum(["complete", "partial"]),
      /** Pending qualification forbids publication, even if a local layer enables the feed. */
      qualification: z.enum(["pending", "qualified"]).optional(),
      minimumRecords: z.number().int().positive().optional(),
      csv: z.literal(true).optional(),
      recordsPath: z.string().min(1).optional(),
      rootElement: z.string().min(1).optional(),
      publicationElement: z.string().min(1).optional(),
      publicationType: z.string().min(1).optional(),
      recordElement: z.string().min(1).optional(),
      totalCountPath: z.string().min(1).optional(),
      /** Where each record of `recordsPath` states its own id, as for pages; else the whole record. */
      idPath: idPathSchema.optional(),
    })
    .strict()
    .superRefine((snapshot, ctx) => {
      if (snapshot.completeness === "partial" && !snapshot.csv) {
        ctx.addIssue({ code: "custom", message: "partial snapshot requires CSV validation" });
      }
      if (
        snapshot.csv &&
        (snapshot.recordsPath || snapshot.recordElement || snapshot.totalCountPath)
      ) {
        ctx.addIssue({ code: "custom", message: "CSV snapshot cannot use JSON/XML paths" });
      }
      if (snapshot.minimumRecords !== undefined && !snapshot.csv) {
        ctx.addIssue({ code: "custom", message: "minimumRecords requires CSV snapshot" });
      }
      if (snapshot.recordsPath && snapshot.recordElement) {
        ctx.addIssue({
          code: "custom",
          message: "snapshot recordsPath and recordElement are mutually exclusive",
        });
      }
      if (snapshot.recordElement) {
        for (const field of ["rootElement", "publicationElement", "publicationType"] as const) {
          if (!snapshot[field]) {
            ctx.addIssue({
              code: "custom",
              path: [field],
              message: `${field} is required for XML snapshot validation`,
            });
          }
        }
      }
      if (snapshot.totalCountPath && !snapshot.recordsPath) {
        ctx.addIssue({
          code: "custom",
          path: ["totalCountPath"],
          message: "totalCountPath requires recordsPath",
        });
      }
      if (snapshot.idPath && !snapshot.totalCountPath) {
        ctx.addIssue({
          code: "custom",
          path: ["idPath"],
          message: "idPath requires totalCountPath",
        });
      }
    })
    .optional(),
  freshnessWindowSec: z.number().int().positive(),
  /**
   * The publisher gives its records other ids as it goes, so that an answer with
   * none of the stored ones is no sign of another publication.
   */
  renewsIds: z.literal(true).optional(),
  accessMode: z.enum(ACCESS_MODES).optional(),
  acquisitionLimits: z
    .object({
      requests: z.number().int().positive(),
      bytes: z.number().int().positive(),
      deadlineSec: z.number().int().positive(),
    })
    .strict()
    .optional(),
  requestLimits: z
    .object({
      perMinute: z.number().int().positive().optional(),
      perDay: z.number().int().positive().optional(),
      maxRadiusKm: z.number().positive().optional(),
      keyScope: z.enum(["instance", "consumer"]).optional(),
    })
    .strict()
    .optional(),
  onDemand: z
    .object({
      cellDeg: z.number().min(1e-9).max(1),
      ttlSec: z.number().int().positive(),
      maxCellsPerRead: z.number().int().min(1).max(64),
      probe: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]),
    })
    .strict()
    .optional(),
  extrasAllow: z.array(z.string().min(1)).optional(),
  extrasFederate: z.boolean().optional(),
  rawRetention: z.enum(RAW_RETENTION_CLASSES).optional(),
  license: z.string().min(1),
  licenseUrl: address.optional(),
  /**
   * The credit shown with the feed's data. `{year}`, its only placeholder, is
   * the UTC year of the data credited (a record's time, else now); see
   * `resolveAttribution`.
   */
  attribution: z.string().min(1),
  attributionPolicy: AttributionPolicy.optional(),
  terms: feedTermsSchema.optional(),
  privacyUrl: address,
  /**
   * The publisher's site, where the attribution links to. Unwritten, it is the
   * origin of the first data endpoint, see `deriveHomepage`.
   */
  homepage: address
    .refine((url) => url.startsWith("https://"), { message: "homepage must be an https URL" })
    .optional(),
  coverage: z
    .object({
      // A national feed names its country; a narrower one its subdivisions.
      countries: z
        .array(
          z
            .string()
            .regex(
              /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/,
              "ISO 3166-1 alpha-2 or ISO 3166-2 code, uppercase",
            ),
        )
        .optional(),
      bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
    })
    .strict()
    .optional(),
  disabled: z
    .object({ reason: z.string().min(1), since: z.iso.date() })
    .strict()
    .optional(),
} as const;

/** A `feeds/<domain>/<region>.jsonc` file; the domain supplies its own feed shape. */
export function regionFileSchema(feedShape: ZodRawShape) {
  return z
    .object({
      $schema: z.string().optional(),
      maintainers: z
        .array(z.object({ name: z.string().min(1), github: z.string().min(1) }).strict())
        .optional(),
      feeds: z.array(z.object(feedShape).strict()),
    })
    .strict();
}

/** `feeds/credentials.jsonc`: credential fields shared by several feeds, by group. */
export const credentialsFileSchema = z
  .object({
    $schema: z.string().optional(),
    credentials: z.record(
      z.string().regex(SLUG, "feed-id-shaped slug"),
      z.record(z.string().regex(FIELD_NAME, "lower-case field name"), credentialFieldSchema),
    ),
  })
  .strict();
