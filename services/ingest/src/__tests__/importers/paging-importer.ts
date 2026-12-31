import { defineImporter, emptyParseOutput } from "@openconditions/ingest-framework/importer";

/**
 * A reader that asks for one page after another, starting where its state
 * says the last poll ended, and carries how many it has read.
 */
export default defineImporter({
  family: "fuel/registers",
  slots: {
    "fuel/minetur": {
      state: { version: 2, reads: [1, 2] },
      plan: (_feed, answers, { state, progress }) => {
        const read = new Set([
          ...((progress as Set<string> | undefined) ?? []),
          ...answers.map(({ body }) => body?.toString("utf8") ?? ""),
        ]);
        if (read.has("")) return { finish: true };
        const after =
          answers.at(-1)?.body?.toString("utf8") ??
          (state === undefined ? "start" : Buffer.from(state.data).toString("utf8"));
        return {
          operations: [{ operation: "page", arguments: { after: `${after} (${read.size})` } }],
          progress: read,
        };
      },
      full: () => emptyParseOutput(),
    },
  },
});
