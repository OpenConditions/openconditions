import type { PolicyReason } from "@openconditions/ingest-framework";

/** What took a use of a source away, in the words of every command and answer that says so. */
export const WITHHELD_BY: Readonly<Record<PolicyReason, string>> = {
  declared: "the definition grants more than was established",
  terms: "a definition withdrew it",
  evidence: "its evidence was missing",
  operator: "an operator denied it",
  restored: "a later change withdrew part of what was restored",
};
