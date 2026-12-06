import { registerMapClickMode, useMapIds } from "@openmapx/web-sdk";
import { useEffect } from "react";
import { CrowdApproachPrompt } from "./CrowdApproachPrompt.js";
import { ReportDialog } from "./ReportDialog.js";
import { useCrowdReportStore } from "./store.js";

/**
 * The approach prompt and the report dialog, mounted with the map layers so
 * the prompt sits in the map box and reads the shared nav incident resource.
 * While the user picks a report location, the next map click places it.
 */
export function CrowdReportsLayer() {
  const { prefix } = useMapIds();
  const clickModeId = `${prefix}report-location`;

  useEffect(
    () =>
      registerMapClickMode(clickModeId, {
        isActive: () => useCrowdReportStore.getState().picking,
        onPick: (lngLat) => useCrowdReportStore.getState().setLocation(lngLat),
      }),
    [clickModeId],
  );

  return (
    <>
      <CrowdApproachPrompt />
      <ReportDialog />
    </>
  );
}
