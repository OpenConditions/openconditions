import type { Compiled } from "../importers/decode.js";

/**
 * The shortest time between two loads of a table a payload found outdated. A
 * publisher whose two documents disagree for hours must not have its table
 * downloaded on every poll.
 */
const OUTDATED_RELOAD_MS = 15 * 60_000;

interface Entry {
  table: Compiled;
  fetchedAt: number;
  triedAt: number;
  outdated?: true;
  /** How long it is kept although outdated: twice as long each time it came back as it was. */
  outdatedMs: number;
}

/** One live binding per feed and role. Replacing it also invalidates a load in flight. */
interface Binding {
  key: string | undefined;
}

export class ReferenceCache {
  readonly #bindings = new Map<string, Binding>();
  readonly #tables = new Map<string, Entry>();
  #bytes = 0;

  constructor(private readonly maxBytes: number) {}

  #drop(key: string) {
    const entry = this.#tables.get(key);
    if (!entry) return;
    this.#bytes -= entry.table.data.buffer.byteLength;
    this.#tables.delete(key);
  }

  #move(binding: Binding, key: string | undefined) {
    const was = binding.key;
    binding.key = key;
    if (was === undefined || was === key) return;
    for (const other of this.#bindings.values()) if (other.key === was) return;
    this.#drop(was);
  }

  forget(feed: string) {
    for (const [owner, binding] of this.#bindings) {
      if (!owner.startsWith(`${feed}\0`)) continue;
      this.#move(binding, undefined);
      this.#bindings.delete(owner);
    }
  }

  outdated(feed: string, role: string) {
    const key = this.#bindings.get(`${feed}\0${role}`)?.key;
    const table = key && this.#tables.get(key);
    if (table) table.outdated = true;
  }

  begin(feed: string, role: string) {
    const owner = `${feed}\0${role}`;
    const binding = { key: this.#bindings.get(owner)?.key };
    this.#bindings.set(owner, binding);
    const current = () => this.#bindings.get(owner) === binding;
    return {
      current,
      discard: () => {
        if (!current()) return;
        this.#move(binding, undefined);
        this.#bindings.delete(owner);
      },
      lookup: (key: string | undefined) => {
        if (!current()) return undefined;
        this.#move(binding, key);
        if (!key) return undefined;
        const entry = this.#tables.get(key);
        if (entry) {
          this.#tables.delete(key);
          this.#tables.set(key, entry);
        }
        return entry;
      },
      store: (table: Compiled, now: number) => {
        const { key } = binding;
        if (!current() || !key) return;
        const last = this.#tables.get(key);
        const same = last?.outdated && Buffer.from(last.table.data).equals(table.data);
        this.#drop(key);
        const size = table.data.buffer.byteLength;
        if (size > this.maxBytes) return;
        for (const oldest of this.#tables.keys()) {
          if (this.#bytes + size <= this.maxBytes) break;
          this.#drop(oldest);
        }
        this.#tables.set(key, {
          table,
          fetchedAt: now,
          triedAt: now,
          outdatedMs: same ? last.outdatedMs * 2 : OUTDATED_RELOAD_MS,
        });
        this.#bytes += size;
      },
    };
  }
}
