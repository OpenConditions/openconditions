import type {
  AcquisitionDescriptor,
  OperationDescriptor,
} from "@openconditions/ingest-framework/importer";

/** The files one round of the plan asks for: as many as a step may hold. */
export const PUN_FILES_PER_ROUND = 1024;

const MAX_FILES = 10_000;

/**
 * What the reader may ask the PUN mirror for: its manifest, and each file the
 * manifest lists with the size and digest it has there. The files of two runs
 * of the mirror never pass for one set, so each names the run that wrote it.
 */
export const PUN_OPERATIONS: Readonly<Record<"index" | "file", OperationDescriptor>> = {
  index: { role: "main", arguments: {}, most: 1 },
  file: {
    url: "https://cruscotto-italia.dati.gov.it/data/pun/{municipality}.json",
    arguments: {
      municipality: { type: "string", pattern: "[0-9]{6}", from: ["index"] },
      size: { type: "integer", min: 1, max: 8 * 1024 * 1024 },
      md5: { type: "string", pattern: "[0-9a-f]{32}", from: ["index"] },
      generation: { type: "instant" },
    },
    most: MAX_FILES,
  },
};

/**
 * What one reading of the manifest may take. The files are fetched after it, on
 * the mirror's own account, which holds all passes of a day to the same budget.
 */
export const PUN_ACQUISITION: AcquisitionDescriptor = {
  name: "PUN",
  rounds: Math.ceil(MAX_FILES / PUN_FILES_PER_ROUND) + 2,
  requests: 30_006,
  answerBytes: 16 * 1024 * 1024,
  totalBytes: 384 * 1024 * 1024,
  timeoutSec: 4 * 60 * 60,
};
