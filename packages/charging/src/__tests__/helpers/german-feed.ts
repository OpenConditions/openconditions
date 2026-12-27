import type { ChargingFeed } from "../../site.js";

export const germanFeed: Readonly<ChargingFeed> = Object.freeze({
  id: "de-test-charging",
  format: "ocpi",
  attribution: "Test publisher",
  license: "CC-BY-4.0",
  region: "de",
});
