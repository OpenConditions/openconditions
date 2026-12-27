import type { ParseOutput, RecordDraft } from "@openconditions/ingest-framework";

export type Component = {
  key: string;
  parentKey?: string;
  kind: string;
  lifecycle?: string;
  externalIds?: { scheme: string; id: string; authority?: string }[];
  details: Record<string, unknown>;
};

export const components = (draft: RecordDraft | undefined) =>
  (draft?.["components"] ?? []) as Component[];

export const evsesOf = (draft: RecordDraft | undefined) =>
  components(draft).filter((c) => c.kind === "evse");

export const connectorsOf = (draft: RecordDraft | undefined, evse: string) =>
  components(draft).filter((c) => c.kind === "connector" && c.parentKey === evse);

// Use the expected wire ID verbatim, independently of the production ID encoder.
export const siteFor = (feedId: string) => (out: ParseOutput, id: string) =>
  out.features.find((f) => f["id"] === `oc:feature:${feedId}:${id}`);
