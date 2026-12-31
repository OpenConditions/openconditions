import { recordSkipped } from "@openconditions/ingest-framework/importer";
import { isRecord, normaliseTariff, OcpiDecodeError, type OcpiTariff } from "@openconditions/ocpi";
import { instantIn } from "../site.js";
import { tariffUnreadValues, unreadableTariff } from "../tariff.js";
import { readDelimited } from "./delimited.js";
import { text } from "./raw.js";

const TARIFF_COLUMNS = ["raw", "start", "end", "id_pdc_itinerance"] as const;

/** One published version of a tariff. */
interface TariffVersion {
  raw: Record<string, unknown>;
  start: number;
  /** Decides between versions of one `start`, whatever the order of the rows. */
  rank: string;
  /** Undefined for a version open to the end, null for one whose end cannot be read. */
  end: string | undefined | null;
  /** The JSON list of the charge points it prices, as written. */
  pdcs: string;
}

// Truncate uniformly whether or not a zone was supplied. timestampRank compares
// the remaining digits separately, so rounding here could reverse two updates.
const instant = (value: unknown) =>
  instantIn("UTC", typeof value === "string" ? value.replace(/(\.\d{3})\d+/, "$1") : value);

/** A date the source may leave out: undefined where it does, null where it writes one that cannot be read. */
const optionalInstant = (value: unknown) =>
  value === undefined || value === null || value === "" ? undefined : (instant(value) ?? null);

const ms = (at: string) => Date.parse(at);

/** Comparable UTC instants, preserving the export's submillisecond precision. */
function timestampRank(value: unknown): string {
  const at = instant(value);
  if (at === undefined) return "";
  const fraction = typeof value === "string" ? value.match(/\.(\d+)/)?.[1] : undefined;
  const extra = (fraction ?? "").slice(3, 9).padEnd(6, "0");
  return new Date(at).toISOString().slice(0, -1) + extra;
}

function earlierEnd(a: TariffVersion["end"], b: TariffVersion["end"]): TariffVersion["end"] {
  if (a === null || b === null) return null;
  if (a === undefined) return b;
  if (b === undefined) return a;
  return ms(a) <= ms(b) ? a : b;
}

/**
 * When a version applies, as both the row (`start`, `end`) and its OCPI tariff
 * (`start_date_time`, `end_date_time`) allow: from the later start to the
 * earlier end. A date that cannot be read is null: the version may not have
 * started, or may have ended.
 */
function windowOf(
  row: Record<string, string>,
  raw: Record<string, unknown>,
): { start: number | null; end: TariffVersion["end"] } {
  const start = instant(row["start"]);
  const tariffStart = optionalInstant(raw["start_date_time"]);
  return {
    start:
      start === undefined || tariffStart === null
        ? null
        : Math.max(ms(start), ms(tariffStart ?? start)),
    end: earlierEnd(optionalInstant(row["end"]), optionalInstant(raw["end_date_time"])),
  };
}

/** Whether a body is the export: its first line names every column. */
const isExport = (body: Buffer) => {
  const line = body.indexOf("\n");
  const names = body.toString("utf8", 0, line < 0 ? body.length : line).split(",");
  const header = names.map((name) =>
    name
      .replace(/^\uFEFF/, "")
      .replaceAll('"', "")
      .trim(),
  );
  return TARIFF_COLUMNS.every((column) => header.includes(column));
};

function json(value: string | undefined): unknown {
  try {
    return JSON.parse(value ?? "");
  } catch {
    return undefined;
  }
}

/** A tariff's id is its party's own: two parties may use one id. */
const tariffKey = (raw: Record<string, unknown>, id: string) =>
  [text(raw["country_code"]), text(raw["party_id"]), id].filter((p) => p !== undefined).join("*");

/**
 * Whether a tariff says how its prices stand to tax: by `tax_included`, or by
 * a component's `vat`, which OCPI 2.2 adds to the price. Of the operators that
 * write neither, some report prices with tax and others without.
 */
const statesTax = (tariff: OcpiTariff) =>
  tariff.tax_included !== undefined ||
  tariff.elements.some((e) => e.price_components.some((c) => c.vat !== undefined));

/**
 * The version of each tariff in force at `now`: of those that have started,
 * the latest, by the tariff's party-qualified id. Versions that start in the
 * same millisecond go by the exact `start`, then `last_updated`; two that tie
 * on both by their text, so that every poll reads the same one. A tariff with
 * a version whose start cannot be read has none: any of them may be the latest.
 */
function versionsInForce(
  feedId: string,
  bodies: readonly Buffer[],
  now: number,
): Map<string, TariffVersion> {
  const versions = new Map<string, TariffVersion>();
  const undecided = new Set<string>();
  for (const body of bodies) {
    // An error page read as an empty export would withdraw every price.
    if (!isExport(body)) throw new Error("the tariffs are not QualiCharge's export");
    readDelimited(body, { delimiter: ",", columns: TARIFF_COLUMNS }, (row) => {
      const raw = json(row["raw"]);
      const id = isRecord(raw) ? text(raw["id"]) : undefined;
      if (!isRecord(raw) || id === undefined) {
        recordSkipped(feedId, "malformed");
        return;
      }
      const key = tariffKey(raw, id);
      const { start, end } = windowOf(row, raw);
      if (start === null) {
        recordSkipped(feedId, "malformed");
        undecided.add(key);
        return;
      }
      if (start > now) return;
      const held = versions.get(key);
      const pdcs = row["id_pdc_itinerance"] ?? "";
      const rank = JSON.stringify([
        timestampRank(row["start"]),
        timestampRank(raw["last_updated"]),
        row["raw"],
        pdcs,
      ]);
      // Copies of the same version can disagree on the export's end date.
      if (held?.start === start && held.rank === rank) {
        held.end = earlierEnd(held.end, end);
        return;
      }
      if (
        held !== undefined &&
        (held.start > start || (held.start === start && held.rank > rank))
      ) {
        return;
      }
      versions.set(key, {
        raw,
        start,
        rank,
        end,
        pdcs,
      });
    });
  }
  for (const key of undecided) versions.delete(key);
  return versions;
}

/**
 * QualiCharge's export of the ad hoc tariffs French operators report, by the
 * itinerance id of the charge points each prices: one row per published
 * version of an OCPI tariff, all versions kept, of which the one in force at
 * `fetchedAt` is read. A tariff whose latest version has ended has none. A
 * charge point several tariffs name has them all, the file not saying which
 * applies. A row or tariff that cannot be read, or that has a date or a
 * restriction that cannot, is skipped as `malformed`; an older version never
 * stands in. A body that is not the export at all fails the parse.
 */
export function irveTariffs(
  feedId: string,
  bodies: readonly Buffer[],
  fetchedAt: string,
): Map<string, OcpiTariff[]> {
  const now = Date.parse(fetchedAt);
  const byPdc = new Map<string, OcpiTariff[]>();
  for (const [key, version] of versionsInForce(feedId, bodies, now)) {
    if (version.end === null) {
      recordSkipped(feedId, "malformed");
      continue;
    }
    if (version.end !== undefined && ms(version.end) <= now) continue;
    const pdcs = json(version.pdcs);
    let tariff: OcpiTariff;
    try {
      tariff = normaliseTariff({
        ...version.raw,
        id: key,
        // `start` moves each time a publisher sends the same tariff again; the
        // tariff's own start does not.
        start_date_time: instant(version.raw["start_date_time"]),
        end_date_time: version.end,
      });
    } catch (error) {
      if (!(error instanceof OcpiDecodeError)) throw error;
      recordSkipped(feedId, error.reason);
      continue;
    }
    if (!Array.isArray(pdcs) || unreadableTariff(tariff)) {
      recordSkipped(feedId, "malformed");
      continue;
    }
    recordSkipped(feedId, "unknown_value", tariffUnreadValues(tariff));
    // Its offer then says nothing of tax, as it does for one no tax applies to.
    if (!statesTax(tariff)) tariff.tax_included = "N/A";
    for (const pdc of new Set(pdcs.map(text))) {
      if (pdc === undefined) continue;
      const held = byPdc.get(pdc);
      if (held === undefined) byPdc.set(pdc, [tariff]);
      else held.push(tariff);
    }
  }
  return byPdc;
}
