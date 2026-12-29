export const COMPOSE_FILE: "deploy/compose/compose.yaml";
export const BUNDLED_FILE: "deploy/compose/compose.bundled.yaml";
export const COMPOSE_SERVICES: string[];
export function renderComposeFiles(
  manifests: Record<string, unknown>,
  release: { version: string; images: Record<string, { repository: string; digest: string }> },
): Record<typeof COMPOSE_FILE | typeof BUNDLED_FILE, string>;
