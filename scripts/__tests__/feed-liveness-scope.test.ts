import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { runFeedsCheck } from "../feeds-check.js";

const { validateChecker } = await import(new URL("../run-feed-liveness.mjs", import.meta.url).href);

it.each([true, false])(
  "retains complete keyless evidence beside unprobed PUN when the checked feed is healthy=%s",
  async (healthy) => {
    const dir = mkdtempSync(join(tmpdir(), "liveness-scope-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "charging"));
    copyFileSync("feeds/charging/it.jsonc", join(dir, "charging/it.jsonc"));
    mkdirSync(join(dir, "roads"));
    const url = "https://example.org/roads";
    writeFileSync(
      join(dir, "roads/lu.jsonc"),
      JSON.stringify({
        $schema: "../schema/roads.schema.json",
        feeds: [
          {
            operator: "test",
            product: "events",
            name: "Test events",
            tier: "authoritative",
            format: "geojson",
            endpoints: { main: { url, cadenceSec: 300 } },
            freshnessWindowSec: 900,
            license: "CC0-1.0",
            attribution: "test",
            privacyUrl: "https://example.org/privacy",
          },
        ],
      }),
    );
    const fetch = vi.fn(
      async (_input: string | URL | Request) =>
        new Response(
          healthy
            ? JSON.stringify({
                type: "FeatureCollection",
                features: [
                  {
                    type: "Feature",
                    id: "1",
                    geometry: { type: "Point", coordinates: [6.13, 49.61] },
                    properties: { id: "1", headline: "Roadworks" },
                  },
                ],
              })
            : "invalid",
        ),
    );
    const reportPath = join(dir, "out.md"),
      receiptPath = join(dir, "result.json");
    const started = new Date().toISOString();
    const exit = await runFeedsCheck(
      ["--keyless", "--report", reportPath, "--result", receiptPath],
      { feedsDir: dir, env: {}, fetch },
    );
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([url]);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    const report = readFileSync(reportPath, "utf8");
    expect(receipt).toMatchObject({
      applicableComplete: true,
      recoveryReview: healthy,
      providerOutcome: healthy ? "healthy" : "unhealthy",
      coverage: {
        planned: 2,
        completed: 2,
        checked: 1,
        skipped: { configuration: 0, unprobed: 1 },
      },
    });
    expect(receipt.results).toContainEqual({
      feedId: "it-agid-pun-charging",
      level: "skipped",
      skipReason: "unprobed",
    });
    expect(report).toContain("1 deliberately unprobed");
    const validate = () => validateChecker(receipt, receipt.context, started, report, exit);
    expect(validate()).toBe(receipt);
    receipt.coverage.skipped.unprobed = 0;
    expect(validate).toThrow("inconsistent/partial coverage");
    receipt.coverage.skipped.configuration = 1;
    receipt.results.find((r: { level: string }) => r.level === "skipped").skipReason =
      "configuration";
    expect(validate).toThrow("inconsistent/partial coverage");
  },
);
