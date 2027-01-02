import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  credentialEnvName,
  credentialValue,
  feedCredentialNames,
  requireCredential,
  strictCredential,
} from "../catalog/credentials.js";
import type { CatalogFeed } from "../catalog/types.js";

import { catalogFeed } from "./helpers/catalog-feed.js";

function feed(partial: Partial<CatalogFeed>): CatalogFeed {
  return catalogFeed({ id: "de-hh-autobahn-flow", ...partial });
}

describe("credentials", () => {
  test("credential env names are derived", () => {
    expect(credentialEnvName("de-hh-autobahn-flow", "sites_subscription_id")).toBe(
      "DE_HH_AUTOBAHN_FLOW_SITES_SUBSCRIPTION_ID",
    );
    expect(credentialEnvName("de-hh-autobahn-flow", "@mobilithek.cert")).toBe("MOBILITHEK_CERT");
    expect(credentialEnvName("us-oh-ohgo-flow", "@us-oh-ohgo.api_key")).toBe("US_OH_OHGO_API_KEY");
  });

  test("a shared ref that is not @group.field has no env name", () => {
    for (const ref of ["@mobilithek", "@mobilithek.", "@.cert", "@mobilithek.cert.pem"]) {
      expect(() => credentialEnvName("de-hh-autobahn-flow", ref), ref).toThrow(
        /not a shared credential ref/,
      );
    }
  });

  test("a value is taken as handed out, and never looked for anywhere else", () => {
    vi.stubEnv("MOBILITHEK_CA", "from the environment");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const name = { name: "mobilithek.ca" };
    expect(credentialValue({ "mobilithek.ca": "  handed out " }, name)).toBe("handed out");
    expect(credentialValue({ "mobilithek.ca": "  " }, name)).toBeUndefined();
    expect(credentialValue({}, name)).toBeUndefined();
    expect(credentialValue({}, { ...name, default: "declared" })).toBe("declared");
  });

  test("a required service secret is read from its _FILE variant and named when missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-cred-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "DATABASE_URL");
    writeFileSync(file, "postgresql://postgres:pw@postgis:5432/openmapx\n");
    expect(requireCredential({ DATABASE_URL_FILE: file }, "DATABASE_URL")).toBe(
      "postgresql://postgres:pw@postgis:5432/openmapx",
    );
    expect(() => requireCredential({ DATABASE_URL: " " }, "DATABASE_URL")).toThrow(
      /DATABASE_URL is required.*DATABASE_URL_FILE/,
    );
  });

  test("a service secret whose _FILE is set but unreadable or empty names the file and why", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-cred-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const missing = join(dir, "absent");
    expect(() => requireCredential({ DATABASE_URL_FILE: missing }, "DATABASE_URL")).toThrow(
      new RegExp(`DATABASE_URL_FILE .*${missing}.*ENOENT`),
    );
    expect(() => strictCredential({ DATABASE_URL_FILE: missing }, "DATABASE_URL")).toThrow(
      /ENOENT/,
    );
    const empty = join(dir, "empty");
    writeFileSync(empty, " \n");
    expect(() => requireCredential({ DATABASE_URL_FILE: empty }, "DATABASE_URL")).toThrow(
      new RegExp(`DATABASE_URL_FILE .*${empty}.*empty`),
    );
    // Neither set: an optional secret is simply absent.
    expect(strictCredential({}, "DATABASE_URL")).toBeUndefined();
  });

  test("names cover auth, template and expand references", () => {
    const names = feedCredentialNames(
      feed({
        credentials: {
          api_key: { title: "Key" },
          region: { title: "Region", optional: true, default: "eu" },
          subs: { title: "Subs" },
        },
        auth: { kind: "query-key", param: "k", credential: "api_key" },
        endpoints: {
          main: {
            urls: ["https://a/${region}/${@shared.token}"],
            headers: { "X-A": "${api_key}" },
            body: "${region}",
            expand: "subs",
            fanout: "all",
            cadenceSec: 60,
          },
        },
      }),
    );
    const own = (field: string) => ({
      account: "de-hh-autobahn-flow",
      field,
      name: `de-hh-autobahn-flow.${field}`,
    });
    expect(names).toEqual([
      { ref: "api_key", ...own("api_key"), optional: false },
      { ref: "region", ...own("region"), optional: true, default: "eu" },
      {
        ref: "@shared.token",
        account: "shared",
        field: "token",
        name: "shared.token",
        optional: false,
      },
      { ref: "subs", ...own("subs"), optional: false },
    ]);
  });

  test("a catalogue child uses its parent's names; mtls ca is optional", () => {
    const names = feedCredentialNames(
      feed({
        id: "de-child-x-events",
        parentSourceId: "de-parent-x-events",
        auth: {
          kind: "mtls",
          cert: "@mobilithek.cert",
          key: "@mobilithek.key",
          ca: "@mobilithek.ca",
        },
      }),
    );
    expect(names.map((n) => [n.name, n.optional])).toEqual([
      ["mobilithek.cert", false],
      ["mobilithek.key", false],
      ["mobilithek.ca", true],
    ]);
    const own = feedCredentialNames(
      feed({
        id: "de-child-x-events",
        parentSourceId: "de-parent-x-events",
        credentials: { k: { title: "K" } },
        auth: { kind: "bearer", credential: "k" },
      }),
    );
    expect(own[0]?.name).toBe("de-parent-x-events.k");
  });

  test("a ref is optional only when every use of it is", () => {
    const names = feedCredentialNames(
      feed({
        auth: { kind: "mtls", cert: "@grp.cert", key: "@grp.key", ca: "@grp.ca" },
        endpoints: {
          main: { url: "https://a", headers: { "X-Ca": "${@grp.ca}" }, cadenceSec: 60 },
        },
      }),
    );
    expect(names.find((n) => n.ref === "@grp.ca")?.optional).toBe(false);
  });
});
