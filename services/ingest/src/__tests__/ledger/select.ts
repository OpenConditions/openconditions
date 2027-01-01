import { expect } from "vitest";

type Draft = Record<string, unknown>;

/**
 * The one reading of a property at a feature, which is named by the id its
 * source gives it, and at a component of it where the reading has one.
 */
export const reading = (feature: string, property: string, component?: string) => {
  const select = (draft: Draft) => {
    const subject = draft["subject"] as { featureId?: string; componentKey?: string } | undefined;
    return (
      draft["property"] === property &&
      subject?.featureId?.split(":").slice(3).join(":") === feature &&
      subject.componentKey === component
    );
  };
  select.toString = () => `${property} of ${feature}${component ? ` ${component}` : ""}`;
  return select;
};

/** The one draft whose source record has this id, for a class that is not identified by it. */
export const sourceRecord = (id: string) => {
  const select = (draft: Draft) =>
    (draft["provenance"] as { recordId?: string } | undefined)?.recordId === id;
  select.toString = () => `source record ${id}`;
  return select;
};

/** An object that says nothing of these members. */
export const silentOn = (...members: string[]) =>
  expect.toSatisfy(
    (value: Draft) => members.every((member) => !(member in value)),
    `says nothing of ${members.join(", ")}`,
  );

/** The result of a quantity reading. */
export const quantity = (value: number, unit: string) => ({ type: "quantity", value, unit });

/** The result of a category reading. */
export const category = (value: string) => ({ type: "category", value });

/** A map position, longitude first. */
export const point = (lon: number, lat: number) => ({
  geometry: { type: "Point", coordinates: [lon, lat] },
});
