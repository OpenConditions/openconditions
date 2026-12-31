import type {
  AcquisitionDescriptor,
  OperationDescriptor,
} from "@openconditions/ingest-framework/importer";

const BASE = "https://www.data.jma.go.jp/developer/xml/";

/** Where JMA keeps its reports, each immutable under its name. */
export const JMA_DATA = `${BASE}data/`;

/** The indexes each product is read from, in order. */
export const JMA_CHANNELS = { quakes: ["eqvol"], alerts: ["extra", "eqvol"] } as const;

/** Past this since the last poll, the recent index may have dropped a report: the long one is read as well. */
export const JMA_GAP_MS = 600_000;

/** What the lifecycle of every reported unit may take, its reports' native XML included. */
export const JMA_STATE_BYTES = 32_000_000;

export const JMA_OPERATIONS: Readonly<Record<string, OperationDescriptor>> = {
  index: {
    url: `${BASE}feed/{channel}.xml`,
    arguments: { channel: { type: "string", values: ["extra", "extra_l", "eqvol", "eqvol_l"] } },
    most: 4,
  },
  report: {
    url: `${JMA_DATA}{message}.xml`,
    arguments: {
      message: { type: "string", pattern: "\\d{14}_\\d+_[A-Z]{4}\\d{2}_\\d{6}", from: ["index"] },
    },
    most: 2_000,
  },
};

export const JMA_ACQUISITION: AcquisitionDescriptor = {
  name: "JMA",
  rounds: 160,
  requests: 4_008,
  answerBytes: 8_000_000,
  // One poll's documents together, cached ones and both warning channels included.
  totalBytes: 16_000_000,
  timeoutSec: 120,
  retries: 1,
  sharedBudget: true,
};

/** Thirty days, longer than the long index reaches back: an earthquake report behind it is ignored. */
export const JMA_QUAKE_HORIZON_MS = 30 * 86_400_000;
