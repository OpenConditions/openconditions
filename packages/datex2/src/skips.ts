import {
  countSkipped,
  recordSkipped,
  type SkipReason,
} from "@openconditions/ingest-framework/importer";

/** How a decoder is run. */
export interface DatexDecodeOptions {
  /**
   * The feed the records and values a decoder leaves unread are counted
   * under (`recordSkipped`). Without one nothing is counted.
   */
  sourceId?: string;
}

/** Count `count` skips of a part, a state or a value for a reason under the options' feed, if it names one. */
export function skipped(options: DatexDecodeOptions, reason: SkipReason, count = 1): void {
  if (options.sourceId !== undefined) countSkipped(options.sourceId, reason, count);
}

/** The same for whole records of a table that do not say which they are. */
export function skippedRecord(options: DatexDecodeOptions, reason: SkipReason, count = 1): void {
  if (options.sourceId !== undefined) recordSkipped(options.sourceId, reason, count);
}
