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
  roles: { main: { required: true } },
};

export const readIndex: ReadIndex = async (index) => {
  const { last_run: generation, files } = JSON.parse(index.toString()).sources.pun as {
    last_run: string;
    files: { key: string; size: number; md5: string }[];
  };
  return files.map(({ key, size, md5 }) => ({
    url: `https://cruscotto-italia.dati.gov.it/data/${key}`,
    size,
    md5,
    stated: { key, generation },
  }));
};
