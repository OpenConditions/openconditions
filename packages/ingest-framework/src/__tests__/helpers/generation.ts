import type { SlotDescriptor } from "@openconditions/importer-contract";
import type { ReadIndex } from "../../fetch-generation.js";

/** A slot whose files an index lists, and what its reader makes of the index in these tests. */
export const generationSlot: SlotDescriptor = {
  id: "pun",
  family: "pun",
  kind: "features",
  products: ["charging"],
  modes: ["full"],
  delivery: "generation",
  operations: {
    file: {
      arguments: { key: { type: "string" }, size: { type: "integer" }, md5: { type: "string" } },
    },
  },
  roles: { main: { required: true } },
};

export const readIndex: ReadIndex = async (index) => {
  const { last_run: generation, files } = JSON.parse(index.toString()).sources.pun as {
    last_run: string;
    files: { key: string; size: number; md5: string }[];
  };
  return {
    operations: files.map(({ key, size, md5 }) => ({
      operation: "file",
      arguments: { key, size, md5, generation },
    })),
  };
};
