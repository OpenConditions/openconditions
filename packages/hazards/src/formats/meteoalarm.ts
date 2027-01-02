import type {
  FeedPayloads,
  ParseContext,
  ParseOutput,
  RecordDraft,
} from "@openconditions/ingest-framework/importer";
import { accountFor, readList } from "@openconditions/ingest-framework/importer";
import { AttributionPublisher } from "@openconditions/model";
import type { Geometry } from "geojson";
import { capOutput } from "../cap/accounting.js";
import { areaShapes } from "../cap/area-shapes.js";
import type { DerivedShape, ShapeTable } from "../cap/situations.js";
import type { CapAlert, CapArea, CapInfo } from "../cap/types.js";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { DERIVED_SHAPE_TOLERANCE_DEG, derivedShape, unionPolygons } from "../geometry.js";
import { isRecord, utcInstant } from "../records.js";
import type { HrCountySnapshot } from "./hr-counties.js";
import { aliasIndex, type MeteoAlarmAliasSnapshot } from "./meteoalarm-aliases.js";
import hrCountySnapshot from "./snapshots/hr-counties.json" with { type: "json" };
import aliasSnapshot from "./snapshots/meteoalarm-aliases.json" with { type: "json" };

/**
 * How long a MeteoAlarm warning may be shown after the answer that stated it. MeteoAlarm's
 * terms allow a redistributor ten minutes behind its site, and OC's share of that is five.
 * With a poll every two minutes that outlasts one that failed.
 */
const SERVE_WINDOW_MS = 300_000;

/**
 * The country of a MeteoAlarm warning from the ISO 3166 numeric code its
 * identifier carries (`2.49.0.0.250.0.FR.…` France, `2.49.0.1.578.0.…`
 * Norway), for every country of the feed's URL list.
 */
const COUNTRY_OF: Readonly<Record<string, string>> = {
  "20": "AD",
  "40": "AT",
  "56": "BE",
  "70": "BA",
  "100": "BG",
  "191": "HR",
  "196": "CY",
  "203": "CZ",
  "208": "DK",
  "233": "EE",
  "246": "FI",
  "250": "FR",
  "300": "GR",
  "348": "HU",
  "352": "IS",
  "372": "IE",
  "376": "IL",
  "380": "IT",
  "428": "LV",
  "440": "LT",
  "442": "LU",
  "470": "MT",
  "498": "MD",
  "499": "ME",
  "528": "NL",
  "578": "NO",
  "616": "PL",
  "620": "PT",
  "642": "RO",
  "688": "RS",
  "703": "SK",
  "705": "SI",
  "724": "ES",
  "752": "SE",
  "756": "CH",
  "804": "UA",
  "807": "MK",
  "826": "GB",
};

const IDENTIFIER_COUNTRY = /^(?:urn:oid:)?2\.49\.0\.[01]\.(\d{1,3})\./;

function countryOf(alert: CapAlert): string | undefined {
  const numeric = IDENTIFIER_COUNTRY.exec(alert.identifier)?.[1];
  const key = numeric === undefined ? undefined : String(Number(numeric));
  return key !== undefined && Object.hasOwn(COUNTRY_OF, key) ? COUNTRY_OF[key] : undefined;
}

interface MeteoAlarmDecoded {
  alerts: CapAlert[];
  /** Entries of the envelope that carry no alert. */
  unreadable: number;
}

function decodeMeteoAlarm(body: Buffer): MeteoAlarmDecoded {
  const warnings = readList(body, "the MeteoAlarm envelope", "warnings");
  const alerts: CapAlert[] = [];
  let unreadable = 0;
  for (const warning of warnings) {
    const alert = isRecord(warning) ? warning["alert"] : undefined;
    if (isRecord(alert) && typeof alert["identifier"] === "string") {
      alerts.push(alert as unknown as CapAlert);
    } else {
      unreadable++;
    }
  }
  return { alerts, unreadable };
}

/**
 * MeteoAlarm's warnings API (`{"warnings": [{"alert": …, "uuid": …}]}`) as
 * CAP messages: the `alert` is CAP written as JSON, every repeatable element
 * a list, which is the shape the CAP mapper reads. `{"warnings": []}` is a
 * country with nothing in force.
 */
export function readMeteoAlarm(body: Buffer): CapAlert[] {
  return decodeMeteoAlarm(body).alerts;
}

let aliases: Map<string, string[]> | undefined;

/**
 * The EMMA regions each other code stands for, from the vendored copy of the
 * "Geocodes Aliases" CSV on MeteoAlarm's Redistribution Hub, built on first
 * use. Regenerated with `pnpm tsx scripts/gen-meteoalarm-aliases.ts` when the
 * Hub's change log lists a new file.
 */
function emmaAliases(): Map<string, string[]> {
  aliases ??= aliasIndex((aliasSnapshot as unknown as MeteoAlarmAliasSnapshot).rows);
  return aliases;
}

const hrSnapshot = hrCountySnapshot as unknown as HrCountySnapshot;

/** The credit every Croatian county shape carries, as the Open Licence asks: source, date, link, changes. */
const HR_COUNTY_TABLE: ShapeTable = {
  ref: "DGU Upravne jedinice INSPIRE",
  version: hrSnapshot.datasetUpdatedAt.slice(0, 10),
  attribution: hrSnapshot.attribution,
  license: hrSnapshot.license,
};

let hrCounties: Map<string, Geometry | null> | undefined;

/**
 * Simplify each Croatian county the first time a warning needs it. MeteoAlarm's
 * Croatian land areas carry EMMA ids its geocode file does not have and NUTS
 * 2021 level-3 codes its alias file does not list, so they are drawn from the
 * State Geodetic Administration's outlines the hazards package carries
 * (`pnpm tsx scripts/gen-hr-county-shapes.ts` refreshes them). The code is a
 * NUTS3 one: EMMA `HR031` is Zagreb and NUTS3 `HR031` is Primorje-Gorski Kotar.
 */
function croatianCounty(value: string): Geometry | null {
  const known = hrCounties?.get(value);
  if (known !== undefined) return known;
  const county = hrSnapshot.counties.find((c) => c.nuts3 === value);
  if (!county) return null;
  const shape = derivedShape(county.geometry, DERIVED_SHAPE_TOLERANCE_DEG);
  hrCounties ??= new Map();
  hrCounties.set(county.nuts3, shape);
  return shape;
}

/**
 * The `meteoalarm` format: the warnings of each country feed as `alert`
 * situations. An area MeteoAlarm names by its `EMMA_ID` is placed at the
 * shape the geocode file gives that region (derived, simplified once, and a
 * shape that does not read is skipped). An area named only by another code
 * (NUTS, Irish FIPS 10-4, Czech CISORP, DWD's warn cells) takes the shapes of
 * the EMMA regions MeteoAlarm's alias table gives that code. A Croatian area
 * neither resolves takes its county's outline from DGU, credited in the
 * location's `locationTable`; any other area keeps its geocodes alone. Where
 * only some of a warning's regions have a shape, its extent is unknown.
 *
 * A message of awareness level green warns of nothing and is none of the
 * situations; it ends the warning it updates.
 *
 * A warning is served for at most five minutes after its country's answer
 * (`freshness.expiresAt` is the earlier of its `expires` and that), because
 * MeteoAlarm's terms bar showing its data later than ten minutes behind its
 * site. An earlier answer that stands in for a country which fails now counts
 * from when it came, so reading it again makes nothing last longer, and once that time is
 * over its warnings are left out. A country payload that is no envelope, and an entry of one that
 * holds no alert, is skipped as `malformed`; that country's warnings have not
 * ended for it, and stay until they expire. The parse fails only
 * when no payload is an envelope.
 */
export function parseMeteoAlarm(
  feed: HazardsReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const bodies = payloads["alerts"] ?? [];
  const alerts: CapAlert[] = [];
  const earlier = new Map<CapAlert, string>();
  let unreadable = 0;
  let unreadablePayloads = 0;
  let firstError: unknown;
  for (const body of bodies) {
    try {
      const decoded = decodeMeteoAlarm(body);
      alerts.push(...decoded.alerts);
      const at = ctx.answeredAt?.(body);
      if (at !== undefined) for (const alert of decoded.alerts) earlier.set(alert, at);
      unreadable += decoded.unreadable;
    } catch (error) {
      unreadablePayloads++;
      accountFor(body);
      firstError ??= error;
    }
  }
  if (bodies.length > 0 && unreadablePayloads === bodies.length) throw firstError;

  const { shapeOf } = areaShapes(feed.id, payloads["geocodes"] ?? [], (properties) => {
    const code = properties["code"];
    return typeof code === "string" ? code : undefined;
  });
  const geometryOf = (area: CapArea): DerivedShape | undefined => {
    // The hub writes the JSON, but an entry that is no name and string value is skipped, not a failed parse.
    const codes = (Array.isArray(area.geocode) ? area.geocode : []).flatMap((g: unknown) =>
      isRecord(g) && typeof g["valueName"] === "string" && typeof g["value"] === "string"
        ? [{ name: g["valueName"].trim(), value: g["value"].trim() }]
        : [],
    );
    // The EMMA ids an area names win; its other codes count only without them,
    // and a Croatian county's outline only when MeteoAlarm's files know neither.
    for (const regionsOf of [
      (c: { name: string; value: string }) => (c.name === "EMMA_ID" ? [c.value] : []),
      (c: { name: string; value: string }) => emmaAliases().get(`${c.name}:${c.value}`) ?? [],
    ]) {
      const regions = codes.flatMap(regionsOf);
      const found = regions.flatMap((id) => shapeOf(id) ?? []);
      const geometry = unionPolygons(found);
      if (geometry !== null)
        return { geometry, origin: "derived", partial: found.length < regions.length };
    }
    const counties = codes.filter((c) => c.name === "NUTS3");
    const found = counties.flatMap((c) => croatianCounty(c.value) ?? []);
    const geometry = unionPolygons(found);
    return geometry === null
      ? undefined
      : {
          geometry,
          origin: "derived",
          partial: found.length < counties.length,
          table: HR_COUNTY_TABLE,
        };
  };

  const expiresAt = (expires: string | undefined, fetchedAt: string): string => {
    const horizon = Date.parse(fetchedAt) + SERVE_WINDOW_MS;
    const at = expires === undefined ? Number.NaN : Date.parse(expires);
    return expires !== undefined && at < horizon ? expires : utcInstant(new Date(horizon));
  };

  const out = capOutput(alerts, feed, {
    fetchedAt: ctx.fetchedAt,
    undecoded: { malformed: unreadable + unreadablePayloads },
    geometryOf,
    expiresAt,
    answeredAt: (alert) => earlier.get(alert),
    countryOf,
    warns,
  });
  const now = Date.parse(ctx.fetchedAt);
  const served = out.situations.filter((draft) => {
    const { expiresAt: until } = draft["freshness"] as { expiresAt: string };
    return Date.parse(until) > now;
  });
  if (out.records) {
    out.records.accepted = served.length;
    out.records.terminal += out.situations.length - served.length;
  }
  out.situations = served;
  for (const draft of out.situations) creditIssuer(draft);
  return out;
}

/**
 * Whether an info block warns of anything. Awareness level 1, green, is
 * MeteoAlarm's for no particular awareness of the weather. Services also end a
 * warning at that level, by an all-clear, which is then what the block says.
 */
function warns(info: CapInfo): boolean {
  const green = (Array.isArray(info.parameter) ? info.parameter : []).some(
    (p: unknown) =>
      isRecord(p) && p["valueName"] === "awareness_level" && /^\s*1\s*;/.test(String(p["value"])),
  );
  const responses: readonly unknown[] = Array.isArray(info.responseType) ? info.responseType : [];
  return !green || responses.some((r) => typeof r === "string" && r.trim() === "AllClear");
}

/**
 * Credits the national service that issued a warning beside the hub: all its
 * names together, or one of them whole where they are too long for a credit.
 * A name is never cut or made up; without one that fits, the CAP message alone
 * says who sent it.
 */
function creditIssuer(draft: RecordDraft): void {
  const { cap } = (draft["details"] ?? {}) as { cap?: { senderName?: unknown; web?: unknown } };
  const written = cap?.senderName;
  const names = (Array.isArray(written) ? written.map((entry) => entry?.text) : [written]).flatMap(
    (name) => (typeof name === "string" && name.trim() !== "" ? [name.trim()] : []),
  );
  const distinct = [...new Set(names)];
  const fits = (name: string) => AttributionPublisher.safeParse({ name }).success;
  const name = [distinct.join(" / "), ...distinct].find(fits);
  if (name === undefined) return;
  const web = typeof cap?.web === "string" ? URL.parse(cap.web) : null;
  const linked =
    web !== null && ["https:", "http:"].includes(web.protocol) && !web.username && !web.password
      ? { name, url: cap?.web }
      : { name };
  const provenance = draft["provenance"] as { attribution: Record<string, unknown> };
  provenance.attribution["publisher"] = AttributionPublisher.safeParse(linked).success
    ? linked
    : { name };
}
