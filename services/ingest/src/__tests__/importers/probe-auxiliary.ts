import { type AuxiliaryReader, defineImporter } from "@openconditions/ingest-framework/importer";

/**
 * Takes the place of the OpenStreetMap package in the tests of auxiliary
 * operations: every line of its body is an order. The one it does not obey is
 * an operation it lacks.
 */

/** A way with a name of some length, so that a few thousand outgrow the credit window. */
const way = (wayId: number, over: object = {}) => ({
  wayId,
  coords: [
    [5, 52],
    [5.1, 52],
  ],
  highway: "primary",
  oneway: false,
  name: "x".repeat(4000),
  ...over,
});

function extract(): AuxiliaryReader {
  let line = "";
  let ways = 0;
  const obey = (order: string): object[] => {
    if (order === "die") process.kill(process.pid, "SIGKILL");
    if (order === "die" || order === "hang") for (;;);
    if (order === "refuse") throw new Error("no roads at https://example.org/a?key=s3cret");
    if (order === "pid") return [way(process.pid)];
    if (order === "invent") return [way(1, { approved: true })];
    return order.startsWith("way") ? [way(ways++)] : [];
  };
  return {
    write(chunk) {
      const lines = (line + chunk.toString("utf8")).split("\n");
      line = lines.pop() ?? "";
      return lines.flatMap(obey);
    },
    close: () => obey(line),
  };
}

export default defineImporter({
  family: "roads/osm",
  auxiliary: { "roads/osm-extract-ways": extract },
});
