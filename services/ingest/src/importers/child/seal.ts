import { Console } from "node:console";

/**
 * Runs before any reader is loaded. Standard output carries the protocol, so
 * whatever a reader logs goes to standard error, which the host bounds and
 * scrubs. The globals that reach a network are gone: the permission model
 * denies the sockets themselves where the runtime covers them.
 */
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
for (const name of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]) {
  Reflect.deleteProperty(globalThis, name);
}
Object.defineProperty(process, "getBuiltinModule", { value: undefined });
