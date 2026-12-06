import { defineWebIntegration } from "@openmapx/web-sdk";
import { CrowdReportsLayer } from "./CrowdReportsLayer.js";
import { ReportFab } from "./ReportFab.js";

export default defineWebIntegration({
  mapLayer: CrowdReportsLayer,
  mapControl: ReportFab,
});
