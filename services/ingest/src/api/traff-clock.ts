import { traffTime } from "@openconditions/publishers";

interface Version {
  request: number;
  signature: string;
  updated: string;
}

export class TraffBusyError extends Error {
  constructor() {
    super("TraFF service busy");
  }
}

const MAX_VERSION_BYTES = 32 * 1024 * 1024;
const versionBytes = (id: string) => 256 + id.length * 2;

/**
 * CoMaps keeps IDs across downloads and subscription changes, even after
 * unsubscribe. Remember collisions only until wall time is strictly newer.
 * No session identifiers, filters or locations belong in this process clock.
 */
export class TraffClock {
  private readonly recent = new Map<string, Version>();
  private bytes = 0;
  private sequence = 0;
  private prunedAt?: string;

  prune(now: string) {
    if (now === this.prunedAt) return;
    this.prunedAt = now;
    for (const [id, version] of this.recent) {
      if (version.updated < now) {
        this.recent.delete(id);
        this.bytes -= versionBytes(id);
      }
    }
  }

  /** Allocate the order before the asynchronous database read. */
  begin(at: Date) {
    const request = ++this.sequence;
    const milliseconds = at.getTime();
    const now = traffTime(milliseconds);
    this.prune(now);
    return {
      milliseconds,
      now,
      issue: (id: string, signature: string, previous?: string) =>
        this.issue(request, id, signature, now, previous),
    };
  }

  /** Reserve before writing. Even a failed write may have sent some bytes.
   * Retrying identical content reuses its version without advancing a cursor. */
  private issue(
    request: number,
    id: string,
    signature: string,
    now: string,
    previous?: string,
  ): string {
    const recent = this.recent.get(id);
    if (
      recent &&
      recent.signature === signature &&
      recent.updated >= now &&
      (!previous || recent.updated >= previous)
    ) {
      recent.request = Math.max(request, recent.request);
      return recent.updated;
    }
    // A slow read must not resurrect stale content over a concurrent update.
    if (recent && recent.request > request) throw new TraffBusyError();
    if (!recent) {
      const size = versionBytes(id);
      if (this.bytes + size > MAX_VERSION_BYTES) throw new TraffBusyError();
      this.bytes += size;
    }
    const last = recent && (!previous || recent.updated > previous) ? recent.updated : previous;
    const updated = last && last >= now ? traffTime(Date.parse(last) + 1000) : now;
    this.recent.set(id, { request, signature, updated });
    return updated;
  }
}

export type TraffPublication = ReturnType<TraffClock["begin"]>;
