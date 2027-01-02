import { Console } from "node:console";

/**
 * Runs before any reader is loaded. Standard output carries the protocol, so
 * whatever a reader logs goes to standard error, which the host bounds and
 * scrubs. What reaches a network or another process is gone: the permission
 * model denies the sockets themselves, and where the host has a filter for it
 * the kernel the signals.
 */
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
for (const name of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]) {
  Reflect.deleteProperty(globalThis, name);
}
for (const name of ["kill", "_kill", "_debugProcess", "_debugEnd"]) {
  Reflect.deleteProperty(process, name);
}
// A module that imports them by name has them from a copy made before this one ran.
process.getBuiltinModule("node:module").syncBuiltinESMExports();
Object.defineProperty(process, "getBuiltinModule", { value: undefined });
