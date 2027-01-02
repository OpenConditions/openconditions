import { expect, it } from "vitest";
import { accountFor } from "../answers.js";
import { defineImporter } from "../define-importer.js";
import { withoutAddresses } from "../free-text.js";
import { emptyParseOutput } from "../parse-output.js";

const words = (text: string) => [{ lang: "de", text }];
const cleared = (text: string) => {
  const description = words(text);
  withoutAddresses({ ...emptyParseOutput(), situations: [{ description }] });
  return description[0]?.text;
};

it.each([
  ["Defekt? Max Mustermann, max.mustermann@example.org.", "Defekt? Max Mustermann, […]."],
  ["Info: jörg+p@straßen.example.de oder a_b@x.io!", "Info: […] oder […]!"],
  ['<a href="mailto:x@example.org">x@example.org</a>', '<a href="mailto:[…]">[…]</a>'],
  ["max@example.org", "[…]"],
])("takes the addresses out of %j", (written, left) => {
  expect(cleared(written)).toBe(left);
});

it.each([
  "Sperrung @ A7, km 5@12.3",
  "Neues unter @DB_Bahn",
  "https://www.google.com/maps/@52.5,13.4,15z",
])("leaves %j as it is", (written) => {
  expect(cleared(written)).toBe(written);
});

it("reads a long text without an address in the time its length takes", () => {
  const long = `${"a".repeat(200_000)}@${"b".repeat(200_000)}`;
  const started = performance.now();
  expect(cleared(long)).toBe(long);
  expect(performance.now() - started).toBeLessThan(2_000);
});

it("reads the prose of a draft wherever it stands, and no id, credit or web address", () => {
  const sender = "warnungen@example.org";
  const kept = {
    id: `oc:situation:x:${sender},1`,
    details: { cap: { sender, references: [`${sender},0,2026-01-01T00:00:00Z`] } },
    url: "https://example.org/?to=max@example.org",
    provenance: { attribution: { provider: "Amt, amt@example.org" } },
  };
  const at = (value: string) => ({
    ...structuredClone(kept),
    comments: [{ type: "public", text: words(value) }],
    effects: [{ issues: [{ sourceText: value }], source: { tokens: { said: [value] } } }],
    location: { address: { street: value, text: value } },
  });
  const reading = (value: string) => ({
    id: "1",
    result: { type: "text", value: words(value) },
  });
  const output = withoutAddresses({
    ...emptyParseOutput(),
    situations: [at("max@example.org")],
    features: [at("max@example.org")],
    offers: [at("max@example.org")],
    observations: [reading("max@example.org")],
  });
  expect(output).toEqual({
    ...emptyParseOutput(),
    situations: [at("[…]")],
    features: [at("[…]")],
    offers: [at("[…]")],
    observations: [reading("[…]")],
  });
});

it("is done with every decode of an importer", () => {
  const body = Buffer.from("x");
  const output = () => {
    accountFor(body);
    return {
      ...emptyParseOutput(),
      observations: [{ result: { type: "text", value: words("max@example.org") } }],
    };
  };
  const { slots } = defineImporter({
    family: "test/reader",
    slots: {
      "test/reader": {
        full: output,
        cell: output,
        status: () => ({ ...output(), rejected: 0 }),
        stream: () => ({ write: () => {}, close: output }),
      },
    },
  });
  const reader = slots["test/reader"]!;
  const payloads = { main: [body] };
  const [feed, ctx] = [{} as never, {} as never];
  for (const { observations } of [
    reader.full!(feed, payloads, ctx),
    reader.cell!(feed, payloads, ctx),
    reader.status!(feed, payloads, ctx, new Map()),
    reader.stream!(feed, ctx).close(),
  ])
    expect(observations).toEqual([{ result: { type: "text", value: words("[…]") } }]);
});
