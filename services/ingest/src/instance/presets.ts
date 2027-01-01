import type { Capacity } from "../capacity/limits.js";
import { factsOf } from "../domains.js";
import type { Basis } from "./basis.js";
import type { ConfigurationFile } from "./configuration.js";

/**
 * Starting points for an installation of a kind. A preset is nothing an instance
 * has: it only writes choices down, in the file any other configuration is
 * previewed and applied from, and every one of them can be edited there.
 */
const PRESETS = {
  /** One region's map and routing: what stations say, without the detail of each lane. */
  regional: { outputs: ["speeds", "overlays", "history", "traveltimes"], keepRaw: false },
  /** A whole country: the counts as well. The detail of each lane stays a choice of its own. */
  national: { outputs: ["speeds", "volumes", "overlays", "history", "traveltimes"], keepRaw: true },
  /** A source for peers, who read what holds now and the events, and never a history. */
  publisher: { outputs: ["speeds", "volumes", "overlays", "traveltimes"], keepRaw: false },
} as const satisfies Record<string, { outputs: readonly string[]; keepRaw: boolean }>;

export type Preset = keyof typeof PRESETS;
export const PRESET_NAMES = Object.keys(PRESETS) as Preset[];

/** `file` with the choices of a preset written out for each feed it selects. */
export function presetOf(
  kind: Preset,
  file: ConfigurationFile,
  { installed }: Pick<Basis, "installed">,
  area?: Capacity["area"],
): ConfigurationFile {
  const { outputs, keepRaw } = PRESETS[kind];
  const definitions = new Map(installed?.catalog.feeds.map((feed) => [feed.id, feed]));
  const feeds = Object.entries(file.feeds).map(([id, feed]) => {
    const definition = definitions.get(id);
    if (definition === undefined) return [id, feed];
    const { options: previous, ...selection } = feed;
    const { outputs: _, keepRaw: __, ...kept } = previous ?? {};
    const chosen = Object.keys(factsOf(definition).outputs).filter((name) =>
      (outputs as readonly string[]).includes(name),
    );
    const options = {
      ...kept,
      ...(chosen.length > 0 ? { outputs: chosen } : {}),
      ...(keepRaw ? {} : { keepRaw: false as const }),
    };
    return [id, { ...selection, ...(Object.keys(options).length > 0 ? { options } : {}) }];
  });
  return {
    ...file,
    feeds: Object.fromEntries(feeds),
    ...(area ? { capacity: { ...file.capacity, area } } : {}),
  };
}
