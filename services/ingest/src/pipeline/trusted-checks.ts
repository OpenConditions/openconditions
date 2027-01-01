import { geonetChecks } from "./geonet-checks.js";
import { jmaChecks } from "./jma-checks.js";
import type { TrustedChecks } from "./session.js";

/** The slots whose sessions are held to more than every session is. No slot needs an entry to run. */
export const TRUSTED_CHECKS: Readonly<Record<string, TrustedChecks>> = {
  "hazards/geonet": geonetChecks,
  "hazards/jma-xml": jmaChecks,
};
