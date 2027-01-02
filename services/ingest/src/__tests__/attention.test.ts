import { describe, expect, it } from "vitest";
import { type AttentionFacts, attentionOf } from "../instance/attention.js";

const approved: AttentionFacts = { approved: true };
const problem = { code: "importer", message: "it does not start" } as const;
const waiting = { reason: "revoked", names: ["a.key"], message: "enter new ones" } as const;

describe("what a selected feed needs its operator for", () => {
  it.each([
    ["nothing, while it is polled", approved, undefined],
    ["another review", { approved: false }, "review"],
    ["an importer that was withdrawn", { ...approved, blocked: "withdrawn" }, "withdrawn"],
    ["what keeps the process from it", { ...approved, problem }, "problem"],
    ["its credentials", { ...approved, waiting: { ...waiting, names: ["a.key"] } }, "credentials"],
  ] as const)("is %s", (_, facts, reason) => {
    expect(attentionOf(facts as AttentionFacts)).toBe(reason);
  });

  it.each([
    ["it was paused", { paused: true }],
    ["it was denied", { denied: true }],
    ["a peer speaks for it", { blocked: "received" }],
    ["what is selected of it serves nothing", { blocked: "unused" }],
    ["the whole instance is held", { blocked: "recovering" }],
  ] as const)("is nothing where %s, whatever else is the matter", (_, stopped) => {
    for (const facts of [
      approved,
      { approved: false },
      { ...approved, problem },
      { ...approved, waiting: { ...waiting, names: ["a.key"] } },
    ]) {
      expect(attentionOf({ ...facts, ...stopped })).toBeUndefined();
    }
  });
});
