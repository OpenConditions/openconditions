import { type CatalogFeed, emptyParseOutput } from "@openconditions/ingest-framework";
import { observationId } from "@openconditions/model";

interface Station {
  id: string;
  lon: number;
  lat: number;
  e5: string;
  capped?: boolean;
}

/**
 * Parses a JSON list of `{ id, lon, lat, e5 }` stations, dated by the fetch;
 * a station marked `capped` stands for an answer cut at a result cap.
 */
export function fuelStations(
  feed: CatalogFeed,
  payloads: Readonly<Record<string, readonly Buffer[]>>,
  {
    format,
    fetchedAt,
    productsComplete,
    isCapped,
  }: {
    format: string;
    fetchedAt: string;
    productsComplete: boolean;
    isCapped?: (station: Station) => boolean;
  },
) {
  const out = emptyParseOutput();
  for (const buffer of payloads["main"] ?? []) {
    const stations = JSON.parse(buffer.toString("utf8")) as Station[];
    for (const s of stations) {
      if (isCapped?.(s)) out.truncated = true;
      const featureId = `oc:feature:${feed.id}:${s.id}`;
      const provenance = {
        origin: "feed",
        sourceId: feed.id,
        sourceFormat: format,
        accessMode: "bulk",
        recordId: s.id,
        attribution: { provider: "payload claim", license: "payload claim" },
        privacy: { class: "authoritative" },
      };
      const location = {
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
        extent: "point",
        geometryOrigin: "source",
        fuzziness: "exact",
      };
      // Scheduled captures use independent freshness objects. A cell answer shares one.
      const shared = { fetchedAt };
      const freshness = () => (productsComplete ? { fetchedAt } : shared);
      out.features.push({
        id: featureId,
        class: "feature",
        kind: "fuel_station",
        temporality: "static",
        lifecycle: "operational",
        name: [{ lang: "de", text: `Station ${s.id}` }],
        location,
        provenance,
        freshness: freshness(),
        access: { audience: "public" },
        components: [
          {
            key: "e5",
            kind: "fuel_product",
            details: {
              kind: "fuel_product",
              v: 1,
              grade: "e5",
              per: "L",
              priceBasis: "gross",
              priceLevel: "standard",
              vehicleScope: "any",
            },
          },
        ],
        details: { kind: "fuel_station", v: 1, productsComplete },
      });
      const price: Record<string, unknown> = {
        class: "observation",
        kind: "observation",
        temporality: "live",
        location,
        provenance,
        freshness: freshness(),
        property: "fuel.price",
        subject: { kind: "feature", featureId, componentKey: "e5" },
        result: { type: "money", amount: s.e5, currency: "EUR", per: "L" },
        phenomenonTime: { instant: fetchedAt },
        aggregation: "instantaneous",
      };
      price["id"] = observationId(feed.id, price as never);
      out.observations.push(price);
      out.offers.push({
        id: `oc:offer:${feed.id}:${s.id}`,
        class: "offer",
        kind: "energy_tariff",
        temporality: "static",
        location,
        provenance,
        freshness: freshness(),
        subject: { class: "feature", id: featureId },
        currency: "EUR",
        elements: [{ components: [{ type: "energy", price: { amount: s.e5, currency: "EUR" } }] }],
        priceIncludesVat: true,
        validity: { status: "active" },
      });
    }
  }
  return out;
}
