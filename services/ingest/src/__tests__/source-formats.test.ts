import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodersOf, sourceFormatsOf } from "@openconditions/importer-contract";
import {
  jsonSchemaArtifacts,
  SourceFormat,
  schemaVersions,
  sealRecord,
} from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { describe, expect, it } from "vitest";
import { SLOTS } from "../importers/registry.js";
import { stampAttribution } from "../pipeline/publish.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { situationDraft } from "./helpers/situations.js";

const PACKAGES = join(import.meta.dirname, "../../../../packages");

describe("the source formats of this service", () => {
  const formats = new Set([...SLOTS.values()].flatMap((slot) => [...sourceFormatsOf(slot)]));

  it("are labels any instance accepts, whichever parsers it runs", () => {
    for (const format of formats) expect(SourceFormat.safeParse(format).success, format).toBe(true);
  });

  it("cover the catalogue's formats and the nine reference decoders", () => {
    for (const feed of REPO_CATALOG.feeds) expect(formats).toContain(feed.format);
    const decoders = [...SLOTS.values()].flatMap(decodersOf);
    expect(decoders).toHaveLength(9);
    for (const decoder of decoders) expect(formats).toContain(decoder);
  });

  it("cover every format a parser writes by name; crowd and derived are no parser's", () => {
    const written = new Map<string, string>();
    const sources = readdirSync(PACKAGES)
      .filter((name) => existsSync(join(PACKAGES, name, "src")))
      .flatMap((name) =>
        readdirSync(join(PACKAGES, name, "src"), { recursive: true, encoding: "utf8" }).map(
          (file) => `${name}/src/${file}`,
        ),
      );
    for (const file of sources) {
      if (!file.endsWith(".ts") || /__tests__|\.test\.ts$|\/test\//.test(file)) continue;
      // How the content hash classifies the field, not a value of it.
      if (file === "model/src/content-hash.ts") continue;
      const source = readFileSync(join(PACKAGES, file), "utf8");
      for (const [, format] of source.matchAll(/sourceFormat: "([^"]+)"/g)) {
        written.set(format!, file);
      }
    }
    expect(written.size).toBeGreaterThan(10);
    const undeclared = [...written].filter(([format]) => !formats.has(format));
    expect(undeclared.sort()).toEqual([
      ["crowd", "model/src/crowd/land.ts"],
      ["derived", "model/src/fusion/fuse.ts"],
    ]);
  });

  it("are no part of the model: a new importer changes no artifact and no advertised version", () => {
    const registry = productionRegistry();
    const artifacts = JSON.stringify([...jsonSchemaArtifacts(registry)]);
    const versions = JSON.stringify(schemaVersions(registry));
    for (const format of ["caltrans-lcs", "fintraffic-stations", "parkapi-v3"]) {
      expect(formats).toContain(format);
      expect(artifacts).not.toContain(`"${format}"`);
    }
    // What the parser of a format added tomorrow writes with today's codes.
    const added = "an-importer-added-tomorrow";
    const situation = situationDraft("S1", {}, "nl-ndw-events") as unknown as {
      provenance: object;
    };
    const sealed = sealRecord(
      registry,
      { ...situation, provenance: { ...situation.provenance, sourceFormat: added } },
      { instanceId: "peer.example.org", revision: 1, recordedAt: "2026-09-06T00:00:00.000Z" },
    );
    expect(sealed.ok && sealed.value).toMatchObject({ provenance: { sourceFormat: added } });
    expect(JSON.stringify([...jsonSchemaArtifacts(registry)])).toBe(artifacts);
    expect(JSON.stringify(schemaVersions(registry))).toBe(versions);
    expect(artifacts).toContain('"maxLength":64,"pattern":"^[a-z0-9]+(?:-[a-z0-9]+)*$"');
  });

  it("are each slot's own: a label another slot declares stops the draft", () => {
    const draft = (sourceFormat: string) => ({ provenance: { sourceFormat } }) as never;
    expect(() => stampAttribution(draft("irve"), repoFeed("fr-irve-charging"))).not.toThrow();
    expect(() => stampAttribution(draft("caltrans-lcs"), repoFeed("fr-irve-charging"))).toThrow(
      "undeclared source format caltrans-lcs",
    );
    // The conditions of a 511 platform carry the platform's format, and only they do.
    const conditions = { ...repoFeed("us-ga-511-cameras"), domain: "roads" };
    expect(() =>
      stampAttribution(draft("ibi511"), { ...conditions, format: "ibi511-conditions" }),
    ).not.toThrow();
    expect(() =>
      stampAttribution(draft("ibi511-conditions"), { ...conditions, format: "ibi511" }),
    ).toThrow(/undeclared source format/);
    expect(() => stampAttribution(draft("datex2-sites"), repoFeed("nl-ndw-flow"))).not.toThrow();
  });

  it("stop a draft that names another", () => {
    const feed = repoFeed("nl-ndw-events");
    const draft = (sourceFormat: string) => ({ provenance: { sourceFormat } }) as never;
    expect(() => stampAttribution(draft("datex2"), feed)).not.toThrow();
    expect(() => stampAttribution({ provenance: {} }, feed)).toThrow(/undeclared source format/);
    expect(() => stampAttribution(draft("typo"), { ...feed, format: "typo" })).toThrow(
      /unknown roads format typo/,
    );
    for (const wrong of ["datex-2", "crowd", "derived", "constructor"]) {
      expect(() => stampAttribution(draft(wrong), feed), wrong).toThrow(/undeclared source format/);
    }
  });
});
