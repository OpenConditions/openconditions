/** Kinds that name what a record does rather than what it is; they fold into the group's nature. */
export const EFFECT_ONLY_KINDS: ReadonlySet<string> = new Set([
  "closure",
  "restriction",
  "winter_operation",
  "other",
]);
