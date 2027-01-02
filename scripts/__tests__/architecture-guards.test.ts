import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hostEntryViolations, importBoundaryViolations } from "../check-import-boundaries.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function violations(source: string, filePath: string): Promise<number> {
  return importBoundaryViolations(source, filePath).length;
}

/** The kernel depends on nothing, a domain model only on the kernel, the assembly only on model packages. */
function modelMayDependOn(name: string, dependency: string): boolean {
  if (name === "@openconditions/model") return false;
  if (name === "@openconditions/model-registry") {
    return /^@openconditions\/model(?:-[a-z0-9-]+)?$/.test(dependency);
  }
  return dependency === "@openconditions/model";
}

describe("AST architecture boundaries", () => {
  const landing = "services/contributions-api/src/landing/insert.ts";

  it.each(["testcontainers", "@testcontainers/postgresql"])(
    "reserves Docker dependencies for named integration tests and helpers: %s",
    async (specifier) => {
      const source = `import * as containers from "${specifier}";`;
      expect(await violations(source, "services/ingest/src/__tests__/example.test.ts")).toBe(1);
      expect(
        await violations(source, "services/ingest/src/__tests__/example.integration.test.ts"),
      ).toBe(0);
      expect(await violations(source, "scripts/helpers/postgres.integration.ts")).toBe(0);
      expect(
        await violations(`await import("${specifier}");`, "scripts/__tests__/example.test.ts"),
      ).toBe(1);
    },
  );

  it.each([
    'import { isPeerBlocked as blocked } from "@openconditions/federation";',
    'import {\n isPeerBlocked\n} from "@openconditions/federation";',
    'export { isPeerBlocked } from "@openconditions/federation";',
    'export * from "@openconditions/federation";',
    'const transport = await import("@openconditions/federation");',
    'const transport = require("@openconditions/federation");',
    'export type Blocked = import("@openconditions/federation").BlockedPeer;',
    'import transport = require("@openconditions/federation");',
    'import { isPeerBlocked } from "../../../../packages/federation/src/peer-blocklist.js";',
  ])("rejects transport dependencies in truth paths: %s", async (source) => {
    expect(await violations(source, landing)).toBe(1);
  });

  it.each(["packages/model/src/kernel/location.ts", "packages/model/src/__tests__/kernel.test.ts"])(
    "keeps the model package free of other OpenConditions packages: %s",
    async (path) => {
      expect(await violations('import { toIsoTimestamp } from "@openconditions/core";', path)).toBe(
        1,
      );
      expect(await violations('import { z } from "zod";', path)).toBe(0);
    },
  );

  it("keeps domain model packages on the kernel alone", async () => {
    const path = "packages/model-roads/src/index.ts";
    expect(await violations('import { kernelModule } from "@openconditions/model";', path)).toBe(0);
    expect(await violations('import { toIsoTimestamp } from "@openconditions/core";', path)).toBe(
      1,
    );
    expect(await violations('import { x } from "@openconditions/model-parking";', path)).toBe(1);
  });

  it("lets the production registry assemble model packages only", async () => {
    const path = "packages/model-registry/src/index.ts";
    expect(await violations('import { kernelModule } from "@openconditions/model";', path)).toBe(0);
    expect(
      await violations('import { roadsModule } from "@openconditions/model-roads";', path),
    ).toBe(0);
    expect(await violations('import { EVENT_PARSERS } from "@openconditions/roads";', path)).toBe(
      1,
    );
  });

  it("lets the registry's fit checks run a domain's real parser", async () => {
    const source = 'import { fuelDomain } from "@openconditions/fuel";';
    const fit = "packages/model-registry/src/__tests__/fit.test.ts";
    expect(await violations(source, fit)).toBe(0);
    for (const domain of ["roads", "parking", "charging", "cameras", "hazards", "border"]) {
      const namedImport = `import { ${domain}Domain } from "@openconditions/${domain}";`;
      expect(await violations(namedImport, fit), domain).toBe(0);
    }
    expect(await violations(source, "packages/model-registry/src/index.ts")).toBe(1);
    for (const other of ["core", "ingest-framework", "storage"]) {
      expect(await violations(`import { x } from "@openconditions/${other}";`, fit)).toBe(1);
    }
  });

  it.each([
    "packages/core/src/db/schema.ts",
    "packages/ingest-framework/src/reproject.ts",
    "packages/datex2/src/parking.ts",
    "packages/ocpi/src/decode.ts",
    "packages/roads/src/__tests__/restriction-effects.test.ts",
    "packages/fuel/src/domain.ts",
    "packages/parking/src/domain.ts",
    "packages/charging/src/domain.ts",
    "packages/cameras/src/domain.ts",
    "packages/hazards/src/domain.ts",
    "packages/hazards/src/cap/situations.ts",
    "packages/weather/src/domain.ts",
    "packages/vehicles/src/domain.ts",
    "packages/border/src/domain.ts",
  ])("keeps the assembled registry out of storage and domain packages: %s", async (path) => {
    expect(
      await violations(
        'import { productionRegistry } from "@openconditions/model-registry";',
        path,
      ),
    ).toBe(1);
    expect(await violations('import { kernelModule } from "@openconditions/model";', path)).toBe(0);
  });

  it("allows explanatory comments and ordinary strings containing forbidden module names", async () => {
    const source = `
      // import { isPeerBlocked } from "@openconditions/federation";
      /* export * from "@openconditions/ingest/pipeline/normalize"; */
      export const note = 'import("@openconditions/probe-spike")';
    `;
    expect(await violations(source, landing)).toBe(0);
  });

  it.each([
    "@openconditions/ingest/pipeline/normalize",
    "@openconditions/ingest/pipeline/publish",
    "../../ingest/src/pipeline/publish.js",
  ])("rejects the removed ingest-service dependency: %s", async (specifier) => {
    // Relative paths resolving to the sibling service are rejected as well.
    const source = `import { stampAttribution } from "${specifier}";`;
    expect(await violations(source, "services/contributions-api/src/server.ts")).toBe(1);
  });

  it.each(["@openconditions/probe-spike", "@divviup/prio3"])(
    "keeps experimental dependencies out of production: %s",
    async (specifier) => {
      expect(
        await violations(`import * as probe from "${specifier}";`, "services/ingest/src/main.ts"),
      ).toBe(1);
      expect(
        await violations(
          `import * as probe from "${specifier}";`,
          "packages/probe-spike/src/index.ts",
        ),
      ).toBe(0);
    },
  );

  it("keeps the schema conformance package to tests, in every layer", async () => {
    const source = 'import { xsdErrors } from "@openconditions/conformance";';
    expect(await violations(source, "packages/roads/src/datex.ts")).toBe(1);
    expect(await violations(source, "packages/roads/src/__tests__/datex.test.ts")).toBe(0);
    expect(await violations(source, "packages/model-roads/src/__tests__/datex2.test.ts")).toBe(0);
    expect(
      await violations(
        'import { DATEX2_V3 } from "@openconditions/conformance/standards/datex2-v3";',
        "packages/model-registry/src/__tests__/fit.test.ts",
      ),
    ).toBe(0);
  });

  it("allows supported packages, local admission rates and test-only imports", async () => {
    expect(
      await violations(
        `
      import { resolveInstanceId } from "@openconditions/core/server";
      import { writeSnapshot } from "@openconditions/storage";
      import { checkReportRate } from "../abuse/rate.js";
    `,
        landing,
      ),
    ).toBe(0);
    expect(
      await violations(
        'import * as probe from "@openconditions/probe-spike";',
        "services/contributions-api/src/__tests__/example.test.ts",
      ),
    ).toBe(0);
  });
});

describe("the importers' boundaries", () => {
  const roads = 'import { parseDatex2 } from "@openconditions/roads";';

  it.each([
    "services/ingest/src/pipeline/run-parse.ts",
    "services/ingest/src/importers/registry.ts",
    "services/federation/src/index.ts",
    "packages/storage/src/index.ts",
    "scripts/export-atlas.ts",
  ])("keep readers out of what runs beside them: %s", async (path) => {
    expect(await violations(roads, path)).toBe(1);
    expect(await violations('import "@openconditions/datex2";', path)).toBe(1);
    expect(await violations('import "@openconditions/roads/test/readers";', path)).toBe(1);
    expect(
      await violations('import { roads } from "@openconditions/roads/descriptor";', path),
    ).toBe(0);
  });

  it("let tests and an importer's own child run a reader", async () => {
    expect(await violations(roads, "services/ingest/src/__tests__/run.test.ts")).toBe(0);
    expect(await violations(roads, "services/ingest/src/importers/child/serve.ts")).toBe(0);
    expect(await violations(roads, "packages/roads/src/importers/datex2.ts")).toBe(0);
  });

  it("keep the road network free of readers and of the framework", async () => {
    const path = "packages/road-network/src/bind/geo.ts";
    for (const name of ["roads", "ingest-framework/importer", "openlr", "storage"]) {
      expect(await violations(`import "@openconditions/${name}";`, path), name).toBe(1);
    }
    for (const name of ["core", "model", "model-roads"]) {
      expect(await violations(`import "@openconditions/${name}";`, path), name).toBe(0);
    }
  });

  it("keep the framework's host side out of readers", async () => {
    const root = 'import { politeFetch } from "@openconditions/ingest-framework";';
    const importer = 'import { defineImporter } from "@openconditions/ingest-framework/importer";';
    for (const path of ["packages/fuel/src/formats/minetur.ts", "packages/datex2/src/xml.ts"]) {
      expect(await violations(root, path)).toBe(1);
      expect(await violations(importer, path)).toBe(0);
    }
    expect(await violations(root, "packages/roads/src/catalog/wzdx.ts")).toBe(0);
  });

  it("keep the child runtime out of its host", async () => {
    for (const source of [
      'import { serve } from "./child/serve.js";',
      'await import("../importers/child/serve.js");',
    ]) {
      expect(await violations(source, "services/ingest/src/importers/runner.ts")).toBe(1);
    }
    expect(
      await violations(
        'import { ImporterChild } from "./child-process.js";',
        "services/ingest/src/importers/runner.ts",
      ),
    ).toBe(0);
  });

  it("follow a descriptor through barrels to a reader or a parser library", () => {
    const base = "packages/fuel/src";
    const files: Record<string, string> = {
      [`${base}/descriptor.ts`]:
        'import { defineDomain } from "@openconditions/ingest-framework/importer";\nimport { NAMES } from "./names/index.js";\nimport type { Row } from "./formats/minetur.js";',
      [`${base}/names/index.ts`]: 'export * from "./list.js";',
      [`${base}/names/list.ts`]: "export const NAMES = [];",
      [`${base}/importers/registers.ts`]: 'import { minetur } from "../formats/minetur.js";',
      [`${base}/formats/minetur.ts`]: 'import { XMLParser } from "fast-xml-parser";',
    };
    const found = (over: Record<string, string> = {}) =>
      hostEntryViolations("fuel", [`${base}/importers/registers.ts`], (path) => {
        return { ...files, ...over }[path];
      }).map(({ file, line, specifier }) => [file, line, specifier]);
    expect(found()).toEqual([]);
    const list = `${base}/names/list.ts`;
    expect(found({ [list]: '\nexport { minetur } from "../formats/minetur.js";' })).toEqual([
      [list, 2, "../formats/minetur.js"],
    ]);
    expect(found({ [list]: 'import { XMLParser } from "fast-xml-parser";' })).toEqual([
      [list, 1, "fast-xml-parser"],
    ]);
    expect(found({ [list]: 'export * from "../importers/registers.js";' })).toEqual([
      [list, 1, "../importers/registers.js"],
    ]);
  });
});

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

describe("workspace dependency declarations", () => {
  it("isolates draft probe dependencies and removes the contributions-to-ingest edge", () => {
    const offenders: string[] = [];
    for (const root of ["packages", "services"]) {
      for (const entry of readdirSync(join(ROOT, root), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        let manifest: Manifest;
        try {
          manifest = JSON.parse(readFileSync(join(ROOT, root, entry.name, "package.json"), "utf8"));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
        if (manifest.name === "@openconditions/probe-spike") continue;
        const runtime = {
          ...manifest.dependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        };
        for (const dependency of Object.keys(runtime)) {
          if (dependency === "@openconditions/probe-spike" || dependency.startsWith("@divviup/")) {
            offenders.push(`${manifest.name} -> ${dependency}`);
          }
          if (
            manifest.name === "@openconditions/contributions-api" &&
            dependency === "@openconditions/ingest"
          ) {
            offenders.push(`${manifest.name} -> ${dependency}`);
          }
          if (
            /^@openconditions\/model(?:-|$)/.test(manifest.name) &&
            dependency.startsWith("@openconditions/") &&
            !modelMayDependOn(manifest.name, dependency)
          ) {
            offenders.push(`${manifest.name} -> ${dependency}`);
          }
          if (
            (manifest.name === "@openconditions/core" ||
              manifest.name === "@openconditions/ocpi" ||
              manifest.name === "@openconditions/roads" ||
              manifest.name === "@openconditions/fuel" ||
              manifest.name === "@openconditions/parking" ||
              manifest.name === "@openconditions/charging" ||
              manifest.name === "@openconditions/cameras" ||
              manifest.name === "@openconditions/hazards" ||
              manifest.name === "@openconditions/weather" ||
              manifest.name === "@openconditions/vehicles" ||
              manifest.name === "@openconditions/border") &&
            dependency === "@openconditions/model-registry"
          ) {
            offenders.push(`${manifest.name} -> ${dependency}`);
          }
        }
        for (const dependency of Object.keys(manifest.devDependencies ?? {})) {
          if (dependency.startsWith("@divviup/"))
            offenders.push(`${manifest.name} -> ${dependency}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("blocks production packages/storage from importing model-registry while allowing tests", async () => {
    const src = 'import { productionRegistry } from "@openconditions/model-registry";';
    expect(await violations(src, "packages/storage/src/write-records.ts")).toBe(1);
    expect(
      await violations(src, "packages/storage/src/__tests__/write-record.integration.test.ts"),
    ).toBe(0);
  });

  it("blocks library packages from importing service internals and keeps integrations on public SDKs", async () => {
    expect(
      await violations(
        'import { x } from "@openconditions/ingest";',
        "packages/roads/src/helper.ts",
      ),
    ).toBe(1);
    expect(
      await violations(
        'import { x } from "@openconditions/ingest";',
        "services/federation/src/sync.ts",
      ),
    ).toBe(1);
    expect(
      await violations(
        'import { x } from "@openconditions/core";',
        "integrations/crowd-reports/src/web/ReportDialog.tsx",
      ),
    ).toBe(1);
    expect(
      await violations(
        'import { validateReportClaim } from "@openconditions/contrib-client";',
        "integrations/crowd-reports/src/web/claim.ts",
      ),
    ).toBe(0);
    expect(
      await violations(
        'const x = <div>{import("@openconditions/storage")}</div>;',
        "integrations/crowd-reports/src/web/ReportDialog.tsx",
      ),
    ).toBe(1);
  });
});

describe("the page on work and locks", () => {
  const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
  const page = read("docs/work-and-locks.md");

  it("lists the locks in the order `lock-order.ts` keeps", () => {
    const order = read("services/ingest/src/authority/lock-order.ts");
    const kept = [...order.matchAll(/^ \* (\d+)\. (.+?)(?= \(|[:;,])/gm)].map((m) => m.slice(1));
    const told = [...page.matchAll(/^\| (\d+) +\| (.+?) +\|/gm)].map((m) => m.slice(1));
    expect(kept.length).toBeGreaterThan(5);
    expect(told).toEqual(kept);
  });

  it("links to files that have what it names", () => {
    const links = [...page.matchAll(/\[`([^`]+)`\]\(https:[^)]+\/blob\/main\/([^)]+)\)/g)];
    expect(links.length).toBe(page.match(/blob\/main/g)?.length);
    for (const [, name = "", file = ""] of links)
      expect(file.endsWith(name) || read(file).includes(name), `${name} in ${file}`).toBe(true);
  });
});
