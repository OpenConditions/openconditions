import {
  type Effect,
  type SituationClass,
  situationEffects,
  type Validity,
} from "@openconditions/model";
import { DATEX2_CAUSE_TYPES } from "@openconditions/model-roads";
import { datexStatesVehicles, vehicleCharacteristicsOf } from "./datex-vehicles.js";
import { type ExportDiagnosticSink, ProjectionDiagnostics } from "./export-diagnostics.js";
import {
  definesManagementNature,
  omittedPath,
  type ProjectionEffect,
  projectionEffects,
  projectionStateAt,
  sameInterval,
} from "./export-validity.js";
import {
  closedByNature,
  effectCode,
  effectDetail,
  effectImpact,
  natureDetail,
  natureRecordCode,
  publicCommentsOf,
  relatedSituationsOf,
  severityOf,
  sourceOf,
  supplementOf,
  trafficDirectionOf,
  worksOf,
} from "./situation-datex-effects.js";
import {
  buildLocation,
  datexStatesTablePlace,
  ownPlace,
  statesDirection,
} from "./situation-datex-location.js";
import {
  PROBABILITY,
  type RecordBody,
  type RecordHeader,
  record,
} from "./situation-datex-record.js";
import { datexStatesTiming, sameDatexSchedule } from "./situation-datex-timing.js";
import {
  type DatexRec,
  type DatexText,
  datexString,
  extended,
  ownEntry,
  roadName,
  sameJson,
} from "./situation-datex-xml.js";
import type { FeedInfo } from "./types.js";
import { buildXmlDocument } from "./xml.js";

export { relatedSituationsOf } from "./situation-datex-effects.js";
export { datexStatesTablePlace } from "./situation-datex-location.js";
export { datexStatesTiming } from "./situation-datex-timing.js";

/**
 * DATEX II v3 SituationPublication emitter over situations. Spec:
 * https://docs.datex2.eu/ (v3 modular schemas: messageContainer / situation /
 * common / locationReferencing). Hand-built with fast-xml-parser, mirroring
 * the reader in `@openconditions/roads`.
 *
 * One `situation` per situation: a record for its nature (`DATEX2_RECORDS`),
 * then one record per effect in force or scheduled that DATEX has a
 * management record for (closures, lane restrictions, contraflow, speed
 * limits, diversions). An effect whose record would repeat the nature record
 * is folded into it; a nature without a record of its own leads with its first
 * effect's. A record keeps the DATEX id it was read from (`sourceRecordRef`),
 * else `<situation id>#<effect id>`. Every record states the situation's
 * probability; severity, the informant, the cause and headline travel on its
 * leading record. A delay (its length, band, description, queue and remaining
 * capacity) supplements that record only when its timing and place agree.
 *
 * The output validates against the base DATEX II v3.7 schemas inside an
 * Exchange 2020 `messageContainer`, but it is NOT SRTI-profile-conformant
 * and NOT NAP-publication-ready — see `docs/datex-conformance.md`. A line is
 * a linear location, a place a location table gave is its Alert-C point, and
 * any other geometry is reduced to a representative point; the publication
 * creator carries one feed-level country.
 *
 * An effect may specify vehicles when vehicleCharacteristicsOf can express
 * the complete condition. Omit unsupported restrictions so a narrower
 * measure never appears to apply to every vehicle.
 */

/** The DATEX records of a situation at `at`; none when DATEX cannot tell it truthfully. */
export function datexRecordsOf(
  situation: DatexRec,
  at: Date,
  report?: ExportDiagnosticSink,
): DatexRec[] {
  const effects = projectionEffects(situation);
  const diagnostics = new ProjectionDiagnostics(situation, report);
  const root = situation["location"] as DatexRec;
  const placeOf = (effect: Effect) => ownPlace(situation, effect) ?? root;
  if (
    diagnostics.blocked("datex", {
      timing: (validity, effect) =>
        effect === undefined
          ? [
              root,
              ...effects.flatMap(({ effect, validityPath }) =>
                validityPath === "/validity" ? [placeOf(effect)] : [],
              ),
            ].every((place) => datexStatesTiming(validity, place["geometry"]))
          : datexStatesTiming(validity, placeOf(effect)["geometry"]),
      place: datexStatesTablePlace,
      vehicles: datexStatesVehicles,
    })
  )
    return [];
  // Relations travel on the situation; only the ones DATEX cannot state are reported here.
  relatedSituationsOf(situation, report);
  const id = situation["id"] as string;
  const version = String(situation["revision"] ?? 1);
  const validity = situation["validity"] as Validity;
  const provenance = situation["provenance"] as DatexRec;
  const freshness = situation["freshness"] as DatexRec;
  const time =
    (provenance["sourceUpdatedAt"] as string | undefined) ?? (freshness["fetchedAt"] as string);
  // The root place, built once for each count of lanes a record states with it.
  const rootLocations = new Map<number | undefined, DatexRec>();
  const rootLocation = (lanesTotal?: number) => {
    let built = rootLocations.get(lanesTotal);
    if (built === undefined) {
      built = buildLocation(root, diagnostics, "/location", undefined, "/location", lanesTotal);
      rootLocations.set(lanesTotal, built);
    }
    return built;
  };
  const probability = PROBABILITY[String(situation["certainty"])] ?? extended("unknown");
  const source = sourceOf(provenance, diagnostics);

  // What the situation says as a whole travels on its leading record. A
  // record has one cause; any other is reported.
  const causes = (situation["causes"] as { type: string }[] | undefined) ?? [];
  const causeType = ownEntry(DATEX2_CAUSE_TYPES, causes[0]?.type) ?? undefined;
  for (const [i, c] of causes.entries())
    if (i > 0 || causeType === undefined)
      diagnostics.emit(
        "field_not_exported",
        "field",
        "omitted",
        `/causes/${i}`,
        `A DATEX record states one cause, of a cause type DATEX has: ${c.type} is not exported.`,
      );
  const lead = {
    severity: severityOf(situation["severity"] as DatexRec | undefined),
    ...(causeType ? { cause: causeType } : {}),
    ...publicCommentsOf(situation, diagnostics),
  };
  const sourceIdOf = (effect: Effect) => effect.sourceRecordRef?.replace(/\/\d*$/, "");
  const fallbackOf = (effect: Effect) => `${id}#${effect.id}`;
  // Reserve source IDs up front so neither a fallback nor its suffix can
  // steal a later record's identity and its delay supplements.
  const sourceIds = new Set(effects.map(({ effect }) => sourceIdOf(effect)));
  const fallbacks = new Set(effects.map(({ effect }) => fallbackOf(effect)));
  const usedIds = new Set([id]);
  const recordIdOf = (effect: Effect) => {
    // The assembler writes a grouped record's reference as `<record id>/<version>`
    // with an integer version or none; the record keeps the id, and the version is the
    // situation's revision. A second effect of one source record cannot share
    // its id, so it is named after the effect.
    const own = sourceIdOf(effect);
    if (own !== undefined && !usedIds.has(own)) {
      usedIds.add(own);
      return own;
    }
    const fallback = fallbackOf(effect);
    let recordId = fallback;
    let suffix = 0;
    while (
      usedIds.has(recordId) ||
      sourceIds.has(recordId) ||
      (suffix > 0 && fallbacks.has(recordId))
    ) {
      recordId = `${fallback}~${++suffix}`;
    }
    usedIds.add(recordId);
    return recordId;
  };
  const classification = situation as unknown as SituationClass;
  const natureCode = natureRecordCode(classification, root);
  // A classification must not recreate a filtered restriction at the root place.
  const natureRepresented = effects.some(
    ({ effect }) =>
      natureCode !== undefined &&
      (definesManagementNature(situation, effect) ||
        effectCode(effect, placeOf(effect)) === natureCode),
  );
  let folded: ProjectionEffect | undefined;
  let natureId = id;
  const pending: {
    code: string;
    header: RecordHeader;
    body: RecordBody;
    context: ProjectionEffect;
  }[] = [];
  for (const context of effects) {
    const { effect, validity: effectWindow } = context;
    if (effect.kind === "delay") continue;
    const projected = projectionStateAt(context, at, true);
    const { state } = projected;
    const path = diagnostics.effectPath(effect);
    if (state === "ended" || state === "unknown") {
      diagnostics.emit(
        state === "ended" ? "effect_ended" : "effect_time_unknown",
        "effect",
        "omitted",
        omittedPath(context, projected, path),
        `No management record is exported for this effect at the evaluation instant: ${state}.`,
        effect,
      );
      continue;
    }
    const code = effectCode(effect, placeOf(effect));
    if (code === undefined) {
      diagnostics.emit(
        "unsupported_effect",
        "effect",
        "omitted",
        `${path}/kind`,
        "This effect has no DATEX management record mapping in the current emitter.",
        effect,
      );
      continue;
    }
    const place = ownPlace(situation, effect);
    // Every record an effect has is network management, which states the
    // directions of traffic it applies to; one along a reference axis has
    // none it can state, unless it is its place's, which the place states.
    if (
      effect.direction !== undefined &&
      trafficDirectionOf(effect) === undefined &&
      !(sameJson(effect.direction, (place ?? root)["direction"]) && statesDirection(place ?? root))
    )
      diagnostics.emit(
        "direction_not_exported",
        "field",
        "omitted",
        `${path}/direction`,
        "This DATEX emitter does not export an effect direction along a reference axis.",
        effect,
      );
    if (
      effect.kind === "detour" &&
      effect.geometry !== undefined &&
      effect.geometry.type !== "LineString"
    )
      diagnostics.emit(
        "field_not_exported",
        "field",
        "omitted",
        `${path}/geometry`,
        "A diversion route is exported as one linear location; this route is not one line.",
        effect,
      );
    if (place === undefined && effect.location?.direction !== undefined)
      diagnostics.emit(
        "direction_not_exported",
        "field",
        "omitted",
        `${path}/location/direction`,
        "This DATEX emitter does not export effect location direction.",
        effect,
      );
    // Only one effect may supply the nature record: never combine independent
    // values, compliance, impact or validity into a synthetic restriction.
    if (
      (code === natureCode || closedByNature(effect, natureCode)) &&
      place === undefined &&
      folded === undefined
    ) {
      folded = context;
      // The nature record is the record the effect was read from, where it was.
      if (effect.sourceRecordRef !== undefined) natureId = recordIdOf(effect);
      continue;
    }
    const lanesTotal = effect.kind === "lane_restriction" ? effect.lanesTotal : undefined;
    pending.push({
      code,
      context,
      header: { id: recordIdOf(effect), version, time, probability, source },
      body: {
        validity: effectWindow,
        geometry: (place ?? root)["geometry"],
        location:
          place === undefined
            ? rootLocation(lanesTotal)
            : buildLocation(
                place,
                diagnostics,
                `${path}/location`,
                effect,
                effect.location?.direction === undefined ? "/location" : `${path}/location`,
                lanesTotal,
              ),
        impact: effectImpact(effect),
        compliance: effect.compliance,
        actionStatus: effect.actionStatus,
        trafficDirection: trafficDirectionOf(effect),
        vehicles: vehicleCharacteristicsOf(effect) ?? undefined,
        detail: effectDetail(effect, diagnostics),
      },
    });
  }
  const resolvedNature =
    natureCode !== undefined && (!natureRepresented || folded !== undefined)
      ? natureCode
      : undefined;
  if (natureCode === undefined)
    diagnostics.emit(
      "unsupported_nature",
      "field",
      "omitted",
      "/type",
      "This situation classification has no DATEX nature record mapping in the current emitter.",
    );
  const bodies =
    resolvedNature !== undefined
      ? [
          {
            code: resolvedNature,
            header: { id: natureId, version, time, probability, source },
            context: folded,
            body: {
              validity: folded?.validity ?? validity,
              geometry: root["geometry"],
              location: rootLocation(
                folded?.effect.kind === "lane_restriction" ? folded.effect.lanesTotal : undefined,
              ),
              impact: folded ? effectImpact(folded.effect) : {},
              compliance: folded?.effect.compliance,
              actionStatus: folded?.effect.actionStatus,
              trafficDirection: folded ? trafficDirectionOf(folded.effect) : undefined,
              vehicles: folded ? (vehicleCharacteristicsOf(folded.effect) ?? undefined) : undefined,
              works: worksOf(situation["details"] as DatexRec | undefined),
              detail: {
                ...natureDetail(classification, resolvedNature),
                ...(folded ? effectDetail(folded.effect, diagnostics) : {}),
              },
            } as RecordBody,
          },
          ...pending,
        ]
      : pending;
  const leading = bodies[0];
  // A delay supplements the record of the source record it was read with,
  // else the leading record.
  const delays = new Map<(typeof bodies)[number], Extract<Effect, { kind: "delay" }>[]>();
  for (const context of effects.filter(({ effect }) => effect.kind === "delay")) {
    const { effect, validity: delayWindow } = context;
    const projected = projectionStateAt(context, at, true);
    const { state } = projected;
    const path = diagnostics.effectPath(effect);
    const sourceRecord = sourceIdOf(effect);
    const target = bodies.find((b) => b.header.id === sourceRecord) ?? leading;
    if (state === "ended" || state === "unknown") {
      diagnostics.emit(
        state === "ended" ? "effect_ended" : "effect_time_unknown",
        "effect",
        "omitted",
        omittedPath(context, projected, path),
        `This delay supplement is not exported at the evaluation instant: ${state}.`,
        effect,
      );
    } else if (
      !target ||
      !sameJson(
        ownPlace(situation, effect),
        target.context && ownPlace(situation, target.context.effect),
      ) ||
      !sameInterval(delayWindow, target.body.validity) ||
      delayWindow.status !== target.body.validity.status ||
      !sameDatexSchedule(delayWindow, target.body.validity) ||
      vehicleCharacteristicsOf(effect) === null ||
      !sameJson(vehicleCharacteristicsOf(effect), target.body.vehicles)
    ) {
      diagnostics.emit(
        "field_not_exported",
        "field",
        "omitted",
        `${path}/delay`,
        "This delay cannot supplement its record: its place, interval, lifecycle or vehicles differ, or no record is available.",
        effect,
      );
    } else if (effect.kind === "delay") {
      // Only an abnormal traffic record states the length of a queue.
      if (effect.queueLength !== undefined && !target.code.startsWith("AbnormalTraffic"))
        diagnostics.emit(
          "field_not_exported",
          "field",
          "omitted",
          `${path}/queueLength`,
          "Only an abnormal traffic record states a queue length; the record it supplements is not one.",
          effect,
        );
      delays.set(target, [...(delays.get(target) ?? []), effect]);
    }
  }
  // A record has only one delay slot. Never choose among conflicting observations.
  for (const [target, supplementing] of delays) {
    const supplements = supplementing.map((effect) => {
      const { queueLength, ...rest } = supplementOf(effect);
      return target.code.startsWith("AbnormalTraffic") ? { ...rest, queueLength } : rest;
    });
    if (new Set(supplements.map((s) => JSON.stringify(s))).size > 1) {
      for (const effect of supplementing)
        diagnostics.emit(
          "conflicting_effects",
          "field",
          "omitted",
          `${diagnostics.effectPath(effect)}/delay`,
          "Different delays cannot share a DATEX record's single supplement.",
          effect,
        );
    } else target.body.supplement = supplements[0];
  }
  if (leading) leading.body.lead = lead;
  return bodies.map(({ code, header, body }) => record(code, header, body));
}

/**
 * The payload's `lang`, the default language of its text: the one language of
 * every headline and road name written, `mul` when they differ, `und` when
 * there is none. Each headline value still states its own.
 */
function publicationLang(situations: readonly DatexRec[]): string {
  const langs = new Set<string>();
  for (const situation of situations) {
    for (const t of (situation["headline"] as DatexText | undefined) ?? []) langs.add(t.lang);
    const places = [situation["location"], ...situationEffects(situation).map((e) => e.location)];
    for (const place of places as (DatexRec | undefined)[]) {
      for (const road of (place?.["roads"] as DatexRec[] | undefined) ?? []) {
        const name = roadName(road);
        if (name) langs.add(name.lang);
      }
    }
  }
  const [only, ...more] = langs;
  if (only === undefined) return "und";
  return more.length > 0 ? "mul" : only;
}

/**
 * Projects situations to a DATEX II v3 `SituationPublication` in an Exchange
 * 2020 snapshot-pull `messageContainer`, evaluated at `at`. `info.timestamp`
 * sets the publication and message time (else `at`); `info.attribution` the
 * national identifier. `country` is the feed-level publication-creator
 * country code (ISO 3166-1 α-2); the default `zz` is the user-assigned code
 * for an aggregate that spans countries.
 */
export function situationsToDatex(
  situations: readonly DatexRec[],
  at: Date = new Date(),
  info: FeedInfo = {},
  country = "zz",
): string {
  const time = info.timestamp ?? at.toISOString();
  const creator = {
    "com:country": country,
    "com:nationalIdentifier": datexString(info.attribution ?? "OpenConditions", undefined, ""),
  };
  const exported = situations.flatMap((situation) => {
    const records = datexRecordsOf(situation, at);
    return records.length > 0 ? [{ situation, records }] : [];
  });
  const payload: DatexRec = {
    "@_xsi:type": "sit:SituationPublication",
    "@_lang": publicationLang(exported.map((e) => e.situation)),
    "@_modelBaseVersion": "3",
    "com:publicationTime": time,
    "com:publicationCreator": creator,
  };
  const related = (situation: DatexRec) => relatedSituationsOf(situation);
  payload["sit:situation"] = exported.map(({ situation, records }) => ({
    "@_id": situation["id"],
    "sit:headerInformation": {
      "com:confidentiality": "noRestriction",
      "com:informationStatus": "real",
    },
    "sit:situationRecord": records,
    ...(related(situation).length > 0 ? { "sit:relatedSituation": related(situation) } : {}),
  }));
  const doc = {
    messageContainer: {
      "@_xmlns": "http://datex2.eu/schema/3/messageContainer",
      "@_xmlns:com": "http://datex2.eu/schema/3/common",
      "@_xmlns:ex": "http://datex2.eu/schema/3/exchangeInformation",
      "@_xmlns:loc": "http://datex2.eu/schema/3/locationReferencing",
      "@_xmlns:sit": "http://datex2.eu/schema/3/situation",
      "@_xmlns:xsi": "http://www.w3.org/2001/XMLSchema-instance",
      "@_modelBaseVersion": "3",
      payload,
      exchangeInformation: {
        "@_modelBaseVersion": "3",
        "ex:exchangeContext": {
          "ex:codedExchangeProtocol": "snapshotPull",
          "ex:exchangeSpecificationVersion": "2020.1",
          "ex:supplierOrCisRequester": { "ex:internationalIdentifier": creator },
        },
        "ex:dynamicInformation": {
          "ex:exchangeStatus": "online",
          "ex:messageGenerationTimestamp": time,
        },
      },
    },
  };
  return buildXmlDocument(doc);
}
