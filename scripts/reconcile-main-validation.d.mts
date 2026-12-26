/** The CI jobs a run must have completed to count as full main validation. */
export const coverage: readonly string[];

export type GithubApi = (route: string, body?: unknown) => Promise<unknown>;

export function createGithubApi(
  token: string,
  adapter?: {
    fetch?: typeof globalThis.fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): GithubApi;

export function reconcileMainValidation(options: {
  api: GithubApi;
  repository: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<unknown>;
