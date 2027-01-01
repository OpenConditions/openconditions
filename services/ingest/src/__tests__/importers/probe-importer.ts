import {
  accountFor,
  defineImporter,
  emptyParseOutput,
  type ParseOutput,
  recordSkipped,
  wholeText,
} from "@openconditions/ingest-framework/importer";

/**
 * A reader whose payload says what it is to do, for the tests of the runner
 * around it. It takes the place of the fuel registers' package.
 */

interface Order {
  do: string;
  count?: number;
  text?: string;
}

const station = (id: string, extra: object = {}) => ({
  id,
  provenance: { sourceFormat: "minetur" },
  ...extra,
});

/** Occupies the process without letting it turn, as a runaway parse does. */
function hang(): never {
  for (;;);
}

/** How many invocations this process has served: it says whether a child was reused. */
let served = 0;

function obey(feedId: string, order: Order): ParseOutput {
  const out = emptyParseOutput();
  served++;
  const text = "x".repeat(200);
  switch (order.do) {
    case "hang":
      return hang();
    case "die":
      process.abort();
      return hang();
    case "exhaust": {
      const held: unknown[] = [];
      for (;;) held.push(new Array(1000).fill(held.length));
    }
    case "records":
      for (let i = 0; i < (order.count ?? 1); i++) out.features.push(station(`s${i}`, { text }));
      break;
    case "giant":
      for (let i = 0; i < 3; i++) out.features.push(station(`s${i}`, { text: text.repeat(3000) }));
      out.features.push(station("giant", { text: text.repeat(100_000) }));
      break;
    case "shared": {
      const location = { geometry: { type: "Point", coordinates: [1, 2] } };
      for (let i = 0; i < 3; i++) out.features.push(station(`s${i}`, { location }));
      break;
    }
    case "mislabel":
      out.features.push({ id: "s", provenance: { sourceFormat: "caltrans-lcs" } });
      break;
    case "misclass":
      out.situations.push(station("s"));
      break;
    case "skip":
      recordSkipped(feedId, "malformed", order.count ?? 1);
      break;
    case "log":
      for (let i = 0; i < (order.count ?? 1); i++) console.log(order.text ?? "a line");
      break;
    case "refuse":
      recordSkipped(feedId, "malformed");
      throw new Error(order.text ?? "refused");
  }
  out.features.push(station("probe", { served, pid: process.pid }));
  return out;
}

export default defineImporter({
  family: "fuel/registers",
  slots: {
    "fuel/minetur": {
      full: (feed, payloads) => {
        const [body] = payloads["main"] ?? [];
        if (body) accountFor(body);
        return obey(feed.id, JSON.parse(body?.toString("utf8") ?? "{}") as Order);
      },
      reference: { table: wholeText((text) => new Map([["text", text]])) },
    },
    "fuel/prix-carburants": { full: () => emptyParseOutput() },
  },
});
