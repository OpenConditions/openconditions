import type { SlotDescriptor } from "@openconditions/importer-contract";
export const key = "roads/river";
export const slot: SlotDescriptor = {
  id: "river",
  family: "river",
  kind: "situations",
  products: ["events"],
  roles: { main: { required: true } },
  modes: ["full"],
};
export const feed = {
  operator: "bridge",
  product: "events",
  name: "River crossings",
  tier: "authoritative",
  format: "river",
  endpoints: { main: { url: "https://bridge.example/closures", cadenceSec: 2 } },
  freshnessWindowSec: 900,
  license: "CC0-1.0",
  licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
  attribution: "Bridge authority",
  privacyUrl: "https://bridge.example/privacy",
  homepage: "https://bridge.example/",
};
