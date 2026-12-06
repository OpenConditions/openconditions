import type { IntegrationStorage, LocalizedText, Translator, WebSdk } from "@openmapx/web-sdk";
import { provideWebSdkHost } from "@openmapx/web-sdk/testing";
import { createElement } from "react";
import { vi } from "vitest";
import enMessages from "../../messages/en.json" with { type: "json" };

export interface RegisteredClickMode {
  isActive: () => boolean;
  onPick: (lngLat: [number, number]) => void;
}

const modes = new Map<string, RegisteredClickMode>();

export function registeredModes(): Map<string, RegisteredClickMode> {
  return modes;
}

export interface MemoryStorage extends IntegrationStorage {
  values: Map<string, string>;
}

export function createMemoryStorage(initial?: Record<string, string>): MemoryStorage {
  const values = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    values,
    get: (name) => values.get(name) ?? null,
    set: (name, value) => {
      values.set(name, value);
    },
    remove: (name) => {
      values.delete(name);
    },
  };
}

function lookupMessage(messages: Record<string, unknown>, key: string): string | undefined {
  let current: unknown = messages;
  for (const part of key.split(".")) {
    if (typeof current !== "object" || current === null || !(part in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : undefined;
}

function createTranslator(namespace?: string): Translator {
  const root = enMessages as Record<string, unknown>;
  const fullKey = (key: string) => (namespace ? `${namespace}.${key}` : key);
  const translate = ((key: string) =>
    lookupMessage(root, fullKey(key)) ?? fullKey(key)) as Translator;
  translate.has = (key: string) => lookupMessage(root, fullKey(key)) !== undefined;
  translate.rich = (key: string) => translate(key);
  return translate;
}

const TestDialog: WebSdk["Dialog"] = ({ open, children }) =>
  open ? createElement("div", { role: "dialog" }, children) : null;

const TestLocationMinimap: WebSdk["LocationMinimap"] = () => null;

const TestMapControlButton: WebSdk["MapControlButton"] = ({ label, onClick, children }) =>
  createElement("button", { type: "button", "aria-label": label, onClick }, children);

function testLocalizedTextFor(text: LocalizedText | undefined, locale: string): string | undefined {
  if (!text || text.length === 0) return undefined;
  const exact = text.find((entry) => entry.lang === locale);
  if (exact) return exact.text;
  const base = locale.split("-")[0];
  const byBase = text.find((entry) => entry.lang.split("-")[0] === base);
  return byBase?.text ?? text[0]?.text;
}

export interface WebSdkTestContext {
  request: ReturnType<typeof vi.fn<ReturnType<WebSdk["useIntegrationFetch"]>>>;
  storage: MemoryStorage;
  modes: Map<string, RegisteredClickMode>;
}

/**
 * Binds test doubles to `@openmapx/web-sdk` through `provideWebSdkHost`.
 * Resets registered click modes and returns controllable `request` and `storage` handles.
 */
export function installWebSdkHost(overrides: Partial<WebSdk> = {}): WebSdkTestContext {
  modes.clear();
  const request = vi.fn<ReturnType<WebSdk["useIntegrationFetch"]>>();
  const storage = createMemoryStorage();

  const defaults: Partial<WebSdk> = {
    useTranslations: (namespace) => createTranslator(namespace),
    useLocale: () => "en",
    localizedTextFor: testLocalizedTextFor,
    Dialog: TestDialog,
    LocationMinimap: TestLocationMinimap,
    MapControlButton: TestMapControlButton,
    useFullScreenOnMobile: () => false,
    mobileFullScreenDialogPaperSx: {},
    useMap: () => ({
      mapRef: { current: null },
      mapReady: true,
      styleVersion: 0,
      flyTo: vi.fn(),
      fitBounds: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      resetBearing: vi.fn(),
    }),
    useMapIds: () => ({
      prefix: "ext:crowd-reports:",
      source: (name) => `ext:crowd-reports:${name}`,
      layer: (name) => `ext:crowd-reports:${name}`,
      image: (name) => `ext:crowd-reports:${name}`,
    }),
    registerMapClickMode: (id, mode) => {
      if (!id.startsWith("ext:crowd-reports:")) {
        throw new Error(`click mode "${id}" must start with "ext:crowd-reports:"`);
      }
      modes.set(id, mode);
      return () => {
        if (modes.get(id) === mode) modes.delete(id);
      };
    },
    useUserLocation: () => null,
    useNavigationActive: () => false,
    useNavigationProgress: () => null,
    useNavIncidents: () => ({ incidents: [] }),
    selectActiveAlert: (alerts, alongMeters, _speedMps, spoken) => {
      const found = alerts.find(
        (alert) => alert.alongMeters >= alongMeters && !spoken.includes(alert.id),
      );
      return found
        ? { alert: found, distanceMeters: found.alongMeters - alongMeters, warn: true }
        : null;
    },
    useIntegrationFetch: () => request,
    useIntegrationStorage: () => storage,
    integrationDatabaseName: (id) => `openmapx:ext:${id}`,
  };

  provideWebSdkHost({ ...defaults, ...overrides });
  return { request, storage, modes };
}

export function resetWebSdkHost(): void {
  modes.clear();
  provideWebSdkHost({});
}
