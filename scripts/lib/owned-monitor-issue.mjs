const positive = (value) => Number.isSafeInteger(value) && value > 0;

/** Validate and snapshot the same fields on listing, before a write and on readback. */
export function ownedMonitorIssue(value, title, diagnostic) {
  if (
    !(
      positive(value?.id) &&
      positive(value.number) &&
      typeof value.node_id === "string" &&
      !value.pull_request &&
      value.state === "open" &&
      value.title === title &&
      value.user?.id === 41898282 &&
      value.user.login === "github-actions[bot]" &&
      value.user.type === "Bot" &&
      typeof value.body === "string" &&
      typeof value.updated_at === "string"
    )
  )
    throw new Error(diagnostic);
  return {
    id: value.id,
    number: value.number,
    node_id: value.node_id,
    state: value.state,
    title: value.title,
    body: value.body,
    updated_at: value.updated_at,
    userId: value.user.id,
  };
}
