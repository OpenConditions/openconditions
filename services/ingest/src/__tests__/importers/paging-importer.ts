import { defineImporter, emptyParseOutput } from "@openconditions/ingest-framework/importer";

/**
 * A reader that asks for one page after another, starting where its state
 * says the last poll ended, and proposes the place this one reached.
 */
export default defineImporter({
  family: "fuel/registers",
  slots: {
    "fuel/minetur": {
      plan: (_feed, answers, { state }) => {
        const last = answers.at(-1);
        if (last === undefined) {
          const after = state === undefined ? "start" : Buffer.from(state.data).toString("utf8");
          return { operations: [{ operation: "page", arguments: { after } }] };
        }
        const next = last.body?.toString("utf8") ?? "";
        return next === ""
          ? { finish: true }
          : { operations: [{ operation: "page", arguments: { after: next } }] };
      },
      full: (_feed, payloads, { state }) => {
        const pages = (payloads["main"] ?? []).map((page) => page.toString("utf8"));
        const seen = state === undefined ? "" : Buffer.from(state.data).toString("utf8");
        return {
          ...emptyParseOutput(),
          state: { version: 2, data: Buffer.from(pages.at(-1) ?? seen) },
        };
      },
    },
  },
});
