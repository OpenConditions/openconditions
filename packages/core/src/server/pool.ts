/** Pool limits must fit the array postgres.js creates for its connections. */
export function parsePoolMax(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) >= 2 ** 32) {
    throw new Error(`${key}: "${env[key]}" must be a positive integer`);
  }
  return Number(raw);
}
