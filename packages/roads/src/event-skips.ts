import { coreLog } from "@openconditions/core";
import { recordSkipped } from "@openconditions/ingest-framework/importer";

export function recordEventSkips(
  format: string,
  sourceId: string,
  noGeometry: number,
  malformed: number,
  unknownValues?: number,
): void {
  if (noGeometry > 0) {
    coreLog.debug(
      `[${format}] ${sourceId}: skipped ${noGeometry} record(s) with no usable geometry`,
    );
    recordSkipped(sourceId, "no_geometry", noGeometry);
  }
  recordSkipped(sourceId, "malformed", malformed);
  if (unknownValues !== undefined) recordSkipped(sourceId, "unknown_value", unknownValues);
}
