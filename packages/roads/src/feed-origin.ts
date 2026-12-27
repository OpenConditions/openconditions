import type { RoadEvent } from "./model.js";
import type { SourceDescriptor } from "./types.js";

export function feedOrigin(source: SourceDescriptor): RoadEvent["origin"] {
  return {
    kind: "feed",
    attribution: {
      provider: source.attribution,
      license: source.license,
      url: source.licenseUrl,
    },
  };
}
