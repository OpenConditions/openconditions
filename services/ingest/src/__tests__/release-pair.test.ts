import { parseRelease, UnsupportedRelease } from "@openconditions/importer-contract";
import { expect, it } from "vitest";
import { HOST_SUPPORT, hostSupport } from "../releases/release.js";
import { memoryRelease, servedBy } from "./helpers/releases.js";

it("requalifies a pin by its exact manifest on one later patch, without qualifying a rebuild or another host", () => {
  const make = (code: string) =>
    memoryRelease(2, {
      readers: [
        { family: "charging/irve", code: Buffer.from(code), slots: servedBy("charging/irve") },
      ],
    });
  const pin = make("reader");
  const pair = { ...HOST_SUPPORT.pair, core: "2.0.1" };
  const pins = [{ pair, digest: pin.digest }];
  expect(() => parseRelease(pin.bytes, hostSupport(pair, []))).toThrow(UnsupportedRelease);
  expect(parseRelease(pin.bytes, hostSupport(pair, pins)).sequence).toBe(2);
  expect(() => parseRelease(make("other").bytes, hostSupport(pair, pins))).toThrow(
    UnsupportedRelease,
  );
  expect(() => parseRelease(pin.bytes, hostSupport({ ...pair, execution: "x9" }, pins))).toThrow(
    UnsupportedRelease,
  );
  expect(() => parseRelease(pin.bytes, { ...hostSupport(pair, pins), capabilities: [] })).toThrow(
    /need status/,
  );
});
