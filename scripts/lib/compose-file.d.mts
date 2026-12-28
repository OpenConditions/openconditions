/** Where the generated file lives, relative to the repository root. */
export const COMPOSE_FILE: string;
/** The services the file runs, by directory: each has a manifest it follows. */
export const COMPOSE_SERVICES: string[];
/** The Compose file for the given manifests (`service.json` contents by directory). */
export function renderComposeFile(manifests: Record<string, unknown>): string;
