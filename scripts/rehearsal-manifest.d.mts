export function rehearsalServiceManifest(
  // biome-ignore lint/suspicious/noExplicitAny: a service manifest is untyped JSON here
  manifest: any,
  image: { repository: string; tag: string; digest: string },
  // biome-ignore lint/suspicious/noExplicitAny: a service manifest is untyped JSON here
): any;
export function rehearsalExtensionManifest(
  // biome-ignore lint/suspicious/noExplicitAny: an extension manifest is untyped JSON here
  extension: any,
  o: {
    repo: string;
    ref: string;
    releaseBase: string;
    archives: Record<string, { sha256: string }>;
  },
  // biome-ignore lint/suspicious/noExplicitAny: an extension manifest is untyped JSON here
): any;
