import { recordSkipped } from "@openconditions/ingest-framework";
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
  end: string | undefined;
  /** The JSON list of the charge points it prices, as written. */
  pdcs: string;
}

const instant = (value: unknown) => instantIn("UTC", value);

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
 * on both by their text, so that every poll reads the same one.
 */
function versionsInForce(
  feedId: string,
  bodies: readonly Buffer[],
  now: number,
): Map<string, TariffVersion> {
  const versions = new Map<string, TariffVersion>();
  for (const body of bodies) {
    readDelimited(body, { delimiter: ",", columns: TARIFF_COLUMNS }, (row) => {
      const raw = json(row["raw"]);
      const id = isRecord(raw) ? text(raw["id"]) : undefined;
      const start = Date.parse(instant(row["start"]) ?? "");
      if (!isRecord(raw) || id === undefined || Number.isNaN(start)) {
        recordSkipped(feedId, "malformed");
        return;
      }
      if (start > now) return;
      const key = tariffKey(raw, id);
      const held = versions.get(key);
      const pdcs = row["id_pdc_itinerance"] ?? "";
      const rank = JSON.stringify([row["start"], text(raw["last_updated"]), row["raw"], pdcs]);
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
        end: instant(row["end"]) ?? instant(raw["end_date_time"]),
        pdcs,
      });
    });
  }
  return versions;
}

/**
 * QualiCharge's export of the ad hoc tariffs French operators report, by the
 * itinerance id of the charge points each prices: one row per published
 * version of an OCPI tariff, all versions kept, of which the one in force at
 * `fetchedAt` is read. A tariff whose latest version has ended has none. A
 * charge point several tariffs name has them all, the file not saying which
 * applies. A row or tariff that cannot be read, or that has a restriction
 * that cannot, is skipped as `malformed`; an older version never stands in.
 */
export function irveTariffs(
  feedId: string,
  bodies: readonly Buffer[],
  fetchedAt: string,
): Map<string, OcpiTariff[]> {
  const now = Date.parse(fetchedAt);
  const byPdc = new Map<string, OcpiTariff[]>();
  for (const [key, version] of versionsInForce(feedId, bodies, now)) {
    if (version.end !== undefined && Date.parse(version.end) <= now) continue;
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
