/**
 * Central diagnostic logging sink for OpenConditions packages and background
 * services outside request-scoped Fastify/Pino loggers.
 *
 * Keeping direct `console.*` calls inside this single module lets Biome
 * enforce `noConsole: "error"` across production package, service, and
 * integration sources while preserving console-level observability for
 * container logs and tests.
 */
export const coreLog = {
  info(...args: unknown[]): void {
    // biome-ignore lint/suspicious/noConsole: central diagnostic log sink
    console.info(...args);
  },
  log(...args: unknown[]): void {
    // biome-ignore lint/suspicious/noConsole: central diagnostic log sink
    console.log(...args);
  },
  warn(...args: unknown[]): void {
    // biome-ignore lint/suspicious/noConsole: central diagnostic log sink
    console.warn(...args);
  },
  error(...args: unknown[]): void {
    // biome-ignore lint/suspicious/noConsole: central diagnostic log sink
    console.error(...args);
  },
  debug(...args: unknown[]): void {
    // biome-ignore lint/suspicious/noConsole: central diagnostic log sink
    console.debug(...args);
  },
};
