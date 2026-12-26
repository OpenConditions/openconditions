import { text } from "node:stream/consumers";
import { redactUrl } from "@openconditions/ingest-framework";
import { describe, expect, it, vi } from "vitest";
import { bodyStreamFrom } from "../pipeline/body-stream.js";

describe("bodyStreamFrom", () => {
  const url = "https://example.test/data?token=private";

  it.each(["stalls", "rejects"])(
    "preserves the redacted HTTP error when cancellation %s",
    async (outcome) => {
      const cancel = vi.fn(() =>
        outcome === "stalls"
          ? new Promise<void>(() => {})
          : Promise.reject(new Error("connection dropped")),
      );
      const response = new Response(new ReadableStream({ cancel }), { status: 503 });
      const open = bodyStreamFrom(async () => response, redactUrl);

      await expect(open(url)).rejects.toThrow(
        new Error("HTTP 503 fetching https://example.test/data?token=***"),
      );
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("leaves a successful response readable by the caller", async () => {
    const open = bodyStreamFrom(async () => new Response("feed bytes"));
    expect(await text(await open(url))).toBe("feed bytes");
  });
});
