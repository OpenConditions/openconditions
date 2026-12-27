import type { SourceDescriptor } from "../../types.js";

export const ndwSource: SourceDescriptor = {
  id: "nl-ndw-events",
  attribution: "NDW / Rijkswaterstaat",
  country: "NL",
  license: "CC0-1.0",
  licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
};
export const finlandSource: SourceDescriptor = {
  id: "fi-digitraffic-events",
  attribution: "Fintraffic / Digitraffic",
  country: "FI",
  license: "CC-BY-4.0",
  licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
};

export const shortNdwSource: SourceDescriptor = { ...ndwSource, attribution: "NDW" };
