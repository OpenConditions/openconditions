import { jcs } from "@openconditions/model";
import type { Configuration, FeedSettings } from "./configuration.js";

/** A value as it is stored: JSON. */
type Stored = string | number | boolean | readonly Stored[] | { readonly [key: string]: Stored };

/** One thing the configuration holds otherwise than before. */
export interface Difference {
  /**
   * `release`: which one is installed, and whether images leave it alone.
   * `limit`: what the instance may take up. `feed`: its selection and settings.
   * `definition`: a feed the instance defines itself.
   */
  part: "release" | "limit" | "feed" | "definition";
  /** The feed it is about; absent for a release and a limit. */
  feed?: string;
  /** What of it, as `selected`, `cadence.data`, `databaseBytes`; a definition that comes or goes has none. */
  setting?: string;
  /** Absent where nothing was set. */
  was?: Stored;
  /** Absent where nothing is set any more. */
  now?: Stored;
}

/** Every value of a JSON object by its path; a list is one value. */
function leaves(value: unknown, path = "", into = new Map<string, Stored>()): Map<string, Stored> {
  if (value === undefined || value === null) return into;
  if (typeof value === "object" && !Array.isArray(value)) {
    for (const [key, part] of Object.entries(value)) {
      leaves(part, path === "" ? key : `${path}.${key}`, into);
    }
  } else into.set(path, value as Stored);
  return into;
}

const isSame = (a: unknown, b: unknown): boolean => jcs(a) === jcs(b);

function between(
  was: unknown,
  now: unknown,
  about: Pick<Difference, "part" | "feed">,
): Difference[] {
  const before = leaves(was);
  const after = leaves(now);
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((setting) => {
    const [a, b] = [before.get(setting), after.get(setting)];
    if (a !== undefined && b !== undefined && isSame(a, b)) return [];
    return [
      {
        ...about,
        setting,
        ...(a === undefined ? {} : { was: a }),
        ...(b === undefined ? {} : { now: b }),
      },
    ];
  });
}

/** What is set of a feed, where that is other than what every feed starts with. */
const settingsOf = (settings: FeedSettings | undefined) =>
  settings && {
    role: settings.role === "primary" ? undefined : settings.role,
    paused: settings.paused || undefined,
    cadence: settings.cadence,
    options: settings.options,
  };

const ids = (...maps: ReadonlyMap<string, unknown>[]) =>
  [...new Set(maps.flatMap((map) => [...map.keys()]))].sort();

/**
 * Everything in which two configurations differ, in one order: exactly what is stored
 * otherwise once the second takes the place of the first. Empty when they are the same.
 */
export function configurationDifferences(was: Configuration, now: Configuration): Difference[] {
  const release = ({ release: digest, previousRelease: previous, pinned }: Configuration) => ({
    digest,
    previous,
    pinned,
  });
  return [
    ...between(release(was), release(now), { part: "release" }),
    ...between(was.capacity, now.capacity, { part: "limit" }),
    ...ids(was.local, now.local).flatMap((feed): Difference[] => {
      const [a, b] = [was.local.get(feed), now.local.get(feed)];
      const about = { part: "definition" as const, feed };
      if (a && b) return between(a.definition, b.definition, about);
      return [
        {
          ...about,
          ...(a ? { was: a.definition as Stored } : {}),
          ...(b ? { now: b.definition as Stored } : {}),
        },
      ];
    }),
    ...ids(was.feeds, now.feeds).flatMap((feed): Difference[] => {
      const [a, b] = [was.feeds.get(feed), now.feeds.get(feed)];
      const about = { part: "feed" as const, feed };
      return [
        ...(a && b ? [] : [{ ...about, setting: "selected", was: !!a, now: !!b }]),
        ...between(settingsOf(a), settingsOf(b), about),
      ];
    }),
  ];
}
