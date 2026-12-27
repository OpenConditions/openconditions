import {
  contributorsForRecords,
  snapshotContributors,
} from "@openmapx/integration-sdk/attribution";
import type { FuelProduct, FuelStation } from "@openmapx/integration-sdk/sites";
import {
  addressOf,
  type CreditSources,
  countryOf,
  credit,
  firstText,
  instantOf,
  keyPrefixesOf,
  type LatestReading,
  list,
  moneyAmount,
  NO_SOURCES,
  newestReading,
  osmOpeningHoursOf,
  pointFeature,
  type Rec,
  readingCredits,
  rec,
  splitKey,
  str,
  stringsOf,
  upstreamCredits,
} from "../features/record.js";

const UNITS = new Set(["L", "kg", "m3"]);
const WIKIDATA_ITEM = /^Q[1-9][0-9]*$/;

function priceOf(reading: LatestReading | undefined): FuelProduct["price"] | undefined {
  const result = rec(reading?.result);
  const amount = moneyAmount(result);
  const currency = str(result["currency"]);
  if (result["type"] !== "money" || amount === undefined || !currency) return undefined;
  return { amount, currency };
}

/**
 * Whether a product is one a station posts at the pump: a standard, gross
 * price. Member, card, fleet and cash prices and net prices are left out; no
 * fuel source publishes them today, and `FuelProduct` has no field to tell
 * them apart from the posted price.
 */
function postedProduct(details: Rec): boolean {
  const level = details["priceLevel"];
  return (
    (level === undefined || level === "standard" || level === "unknown") &&
    details["priceBasis"] !== "net"
  );
}

/** A product for lorries only (OSM's `hgv_diesel`), or undefined for one any vehicle may buy. */
function lorryOnly(details: Rec): "hgv" | undefined {
  return details["vehicleScope"] === "hgv" ? "hgv" : undefined;
}

/**
 * An OpenConditions `fuel_station` record with its latest readings as a
 * station. Every source `excluded` holds is taken out: its credit, its
 * readings (a fused reading with an excluded contributor too) and the products
 * only it published. Crowd reports are the instance's own and public: a
 * reading they contributed to is kept and credits them. Null when the record
 * is not a placeable fuel station, or when the record's survivor is excluded:
 * the name, brand, address and opening hours are the survivor's and cannot be
 * told apart from it. A credit the record carries without a link takes its
 * source's link from `sources`.
 */
export function recordToFuelStation(
  record: Rec,
  latest: readonly LatestReading[],
  excluded: (sourceId: string) => boolean = () => false,
  sources: CreditSources = NO_SOURCES,
): FuelStation | null {
  const point = pointFeature(record, "fuel_station", latest, excluded);
  if (!point) return null;
  const { id, location, coordinates, kept, readings, survivor } = point;
  const prefixes = keyPrefixesOf(record, point.all);

  const reading = (property: string, componentKey: string) =>
    newestReading(readings, property, componentKey);

  const products: FuelProduct[] = [];
  for (const component of list(record["components"])) {
    const rawKey = str(component["key"]);
    const details = rec(component["details"]);
    const grade = str(details["grade"]);
    const per = details["per"];
    if (component["kind"] !== "fuel_product" || !rawKey || !grade) continue;
    if (typeof per !== "string" || !UNITS.has(per) || !postedProduct(details)) continue;
    const { source = survivor.id, key } = splitKey(rawKey, prefixes);
    const vehicleScope = lorryOnly(details);
    const held = products.findIndex((p) => p.key === key);
    // Two products under one key are one product: a priced one replaces an unpriced one.
    if (products[held]?.price !== undefined) continue;
    const priced = reading("fuel.price", rawKey);
    const stocked = reading("fuel.product_available", rawKey);
    if (excluded(source) && priced === undefined && stocked === undefined) continue;
    const price = priceOf(priced);
    if (held !== -1 && price === undefined) continue;
    const priceAt = price ? instantOf(priced?.phenomenonTime) : undefined;
    const inStock = rec(stocked?.result)["value"];
    const service = details["service"];
    const product: FuelProduct = {
      key,
      contributors: readingCredits(
        price ? priced : undefined,
        typeof inStock === "boolean" ? stocked : undefined,
      ),
      grade,
      ...(service === "self" || service === "served" ? { service } : {}),
      ...(vehicleScope ? { vehicleScope } : {}),
      per: per as FuelProduct["per"],
      ...(price ? { price } : {}),
      ...(priceAt ? { priceAt } : {}),
      // An explicit stock-out outweighs a price still on record.
      available: inStock === false ? false : price || inStock === true ? true : "unknown",
    };
    if (held === -1) products.push(product);
    else products[held] = product;
  }

  const details = rec(record["details"]);
  const name = firstText(record["name"]);
  const brand = str(details["brand"]);
  const brandWikidata = str(details["brandWikidata"]);
  const country = countryOf(location);
  const address = addressOf(location);
  const openingHours = osmOpeningHoursOf(record["openingHours"]);
  const payment = stringsOf(rec(record["access"])["payment"]);
  const amenities = stringsOf(record["amenities"]);
  const truckSuitable = details["truckSuitable"];
  return {
    id,
    name: name ?? brand ?? "",
    ...(brand ? { brand } : {}),
    ...(brandWikidata && WIKIDATA_ITEM.test(brandWikidata) ? { brandWikidata } : {}),
    ...(country ? { country } : {}),
    coordinates,
    ...(address ? { address } : {}),
    ...(openingHours ? { openingHours } : {}),
    products,
    productsComplete: details["productsComplete"] === true,
    ...(payment.length > 0 ? { payment } : {}),
    ...(amenities.length > 0 ? { amenities } : {}),
    ...(typeof truckSuitable === "boolean" ? { truckSuitable } : {}),
    sources: [...new Set(kept.map((s) => s.id))],
    attributions: snapshotContributors(
      kept.map((s) => credit(s, sources)),
      upstreamCredits(kept, sources),
      contributorsForRecords(products),
    ),
  };
}
