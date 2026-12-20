export interface RehearsalServiceManifest extends Record<string, unknown> {
  container?: Record<string, unknown> & {
    image?: string;
    tag?: string;
    digest?: string;
  };
}

export interface RehearsalExtensionService extends Record<string, unknown> {
  repo?: string;
  ref?: string;
}

export interface RehearsalExtensionIntegration extends Record<string, unknown> {
  id: string;
  artifact?: string;
  sha256?: string;
}

export interface RehearsalExtensionManifest extends Record<string, unknown> {
  services: RehearsalExtensionService[];
  integrations: RehearsalExtensionIntegration[];
}

export function rehearsalServiceManifest<T extends RehearsalServiceManifest>(
  manifest: T,
  image: { repository: string; tag: string; digest: string },
): T & { container: Record<string, unknown> & { image: string; tag: string; digest: string } };

export function rehearsalExtensionManifest<T extends RehearsalExtensionManifest>(
  extension: T,
  o: {
    repo: string;
    ref: string;
    releaseBase: string;
    archives: Record<string, { sha256: string }>;
  },
): T & {
  services: Array<RehearsalExtensionService & { repo: string; ref: string }>;
  integrations: Array<RehearsalExtensionIntegration & { artifact: string; sha256: string }>;
};
