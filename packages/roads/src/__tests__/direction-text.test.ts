import { describe, expect, it } from "vitest";
import { directionFromText } from "../situation/location.js";

describe("directionFromText", () => {
  it("reads German both-direction words as both, keeping the publisher's text", () => {
    for (const text of ["Beidseitig", "in beiden Richtungen", "beide Richtungen"]) {
      expect(directionFromText(text, false), text).toEqual({ value: "both", basis: "text", text });
    }
  });

  it("reads no direction where the publisher says it has none", () => {
    for (const text of ["N/A", "NONE", "Unknown", "undefined", " ", undefined]) {
      expect(directionFromText(text, false), text).toBeUndefined();
    }
  });

  it("reads a bearing within the circle, and none beyond it", () => {
    for (const [text, bearingDeg] of [
      ["0", 0],
      ["76.5", 76.5],
      ["360", 0],
    ] as const) {
      const expected = { value: "unknown", basis: "bearing", bearingDeg };
      expect(directionFromText(text, false), text).toEqual(expected);
    }
    expect(directionFromText("361", false)).toBeUndefined();
    expect(directionFromText("999", false)).toBeUndefined();
  });

  it("leaves one side it does not name an unknown direction", () => {
    expect(directionFromText("Einseitig", false)).toEqual({
      value: "unknown",
      basis: "text",
      text: "Einseitig",
    });
  });
});
