import { describe, expect, test } from "vitest";
import { renderDirectory } from "../gen-source-directory.js";
import { buildDirectory, DirectoryIssues, directoryMarkdown } from "../lib/source-directory.js";

const feed = (id: string, over: object = {}) => ({
  id,
  domain: "roads",
  name: `Roads of ${id}`,
  attribution: `Agency of ${id}, CC BY 4.0`,
  coverage: { countries: ["DE-BW"] },
  terms: { url: `https://data.example.org/${id}`, reviewedAt: "2026-11-02" },
  endpoints: { main: { url: "https://internal.example.org/feed?apikey=${api_key}" } },
  credentials: { api_key: { title: "Key", setup: { email: "person@example.org" } } },
  maintainers: [{ github: "somebody" }],
  disabled: undefined,
  ...over,
});
const atlas = (...feeds: object[]) => [{ files: { secret: "never read" }, feeds }];
const review = (over: object = {}) => ({
  include: {},
  withhold: {},
  leads: {},
  unavailable: {},
  removed: {},
  ...over,
});
const LEAD = {
  domain: "roads",
  name: "City works",
  publisher: "City of Example",
  coverage: ["FR"],
  evidence: { url: "https://open.example.org/works", checkedAt: "2026-12-01" },
  access: "unknown",
};
const issuesOf = (make: () => unknown): readonly string[] => {
  try {
    make();
  } catch (err) {
    if (err instanceof DirectoryIssues) return err.issues;
    throw err;
  }
  return [];
};

describe("the source directory", () => {
  test("shows the named fields of an integrated source, a lead and one that is gone, and no more", () => {
    const entries = buildDirectory(
      atlas(feed("a"), feed("b", { disabled: { reason: "private talks are under way" } }), {
        ...feed("a-child"),
        parentSourceId: "a",
      }),
      review({
        include: { a: {}, b: { note: "Closed for now." } },
        leads: { c: LEAD },
        unavailable: { d: { ...LEAD, note: "The publisher ended it." } },
      }),
    );
    expect(entries).toEqual([
      {
        id: "a",
        domain: "roads",
        name: "Roads of a",
        publisher: "Agency of a",
        coverage: ["DE-BW"],
        evidence: { url: "https://data.example.org/a", checkedAt: "2026-11-02" },
        access: "key",
        status: "integrated",
      },
      expect.objectContaining({ id: "b", status: "unavailable", note: "Closed for now." }),
      { id: "c", ...LEAD, status: "lead" },
      expect.objectContaining({ id: "d", status: "unavailable" }),
    ]);
    const shown = directoryMarkdown(entries);
    for (const hidden of [
      "internal",
      "apikey",
      "person@",
      "somebody",
      "private talks",
      "a-child",
    ]) {
      expect(shown).not.toContain(hidden);
    }
  });

  test("lists nothing by itself: every source is included, withheld or removed by name", () => {
    expect(issuesOf(() => buildDirectory(atlas(feed("a")), review()))).toEqual([
      "a is undecided: include or withhold it",
    ]);
    const without = { withhold: { a: "its terms are unclear" } };
    expect(buildDirectory(atlas(feed("a")), review(without))).toEqual([]);
    expect(
      buildDirectory(atlas(feed("a")), review({ removed: { a: "its publisher asked us to" } })),
    ).toEqual([]);
    expect(
      issuesOf(() =>
        buildDirectory(
          atlas(feed("a")),
          review({ include: { a: {}, gone: {} }, leads: { a: LEAD }, removed: { gone: "x" } }),
        ),
      ),
    ).toEqual([
      "a is in the atlas and no lead any more",
      "a is under include and leads",
      "gone is not in the atlas: take it out, or list it by hand",
      "gone is under include and removed",
    ]);
  });

  test("takes a correction over the atlas, and refuses a field it does not know", () => {
    const correction = { publisher: "The Agency", coverage: ["DE"], access: "certificate" };
    const [entry] = buildDirectory(atlas(feed("a")), review({ include: { a: correction } }));
    expect(entry).toMatchObject(correction);
    expect(() =>
      buildDirectory(atlas(feed("a")), review({ include: { a: { contact: "x" } } })),
    ).toThrow(/contact/);
  });

  test.each([
    ['<a href="https://data.example.org">Agency</a> of Roads, CC BY 4.0', "Agency of Roads"],
    ["Agency of <scr<script>ipt", "Agency of script"],
    ["Agency < Roads", "Agency Roads"],
  ])("names the publisher of %s without markup", (attribution, publisher) => {
    const [entry] = buildDirectory(
      atlas(feed("a", { attribution })),
      review({ include: { a: {} } }),
    );
    expect(entry?.publisher).toBe(publisher);
  });

  test.each([
    ["http://data.example.org/terms", "not encrypted"],
    ["https://user:pass@data.example.org/", "credentials"],
    ["https://data.example.org/?token=abc", "a token"],
    ["https://10.0.0.8/terms", "a private address"],
    ["https://feeds.internal/terms", "a private name"],
    ["https://data.example.org/${api_key}", "a placeholder"],
  ])("refuses evidence at %s (%s)", (url) => {
    const withUrl = feed("a", { terms: { url, reviewedAt: "2026-11-02" } });
    expect(issuesOf(() => buildDirectory(atlas(withUrl), review({ include: { a: {} } })))).toEqual([
      "a: evidence.url: a public https address without a credential",
    ]);
  });

  test("tells a source with a key from one that is open, or only better with one", () => {
    const access = (over: object) =>
      buildDirectory(atlas(feed("a", over)), review({ include: { a: {} } }))[0]?.access;
    const open = { main: { url: "https://x.example.org" } };
    expect(access({ endpoints: open, credentials: undefined })).toBe("open");
    expect(access({ endpoints: { main: { url: "${@overpass.url}" } }, credentials: {} })).toBe(
      "open",
    );
    expect(access({ credentials: { api_key: { optional: true } } })).toBe("optional_key");
    expect(access({ endpoints: open, auth: { kind: "mtls", certField: "@m.cert" } })).toBe(
      "certificate",
    );
    expect(access({ endpoints: open, auth: { kind: "basic" }, credentials: undefined })).toBe(
      "key",
    );
  });

  test("is checked in as the atlas and its review make it", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../../docs/source-directory.md", import.meta.url), "utf8");
    expect(page).toBe(await renderDirectory());
    // Nothing that lets anybody in, and no address data is fetched from.
    expect(page).not.toMatch(/\$\{|api_?key=|token=|BEGIN |mdp-msa-endpoint/i);
  });
});
