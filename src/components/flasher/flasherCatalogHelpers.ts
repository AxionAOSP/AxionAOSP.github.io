// SPDX-License-Identifier: Apache-2.0
import { CONTROL_CHAR_PATTERN, parseCodename } from "@/lib/flasher/catalog";
import { getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import type {
  BuildFlavor, CdnFileEntry, DeviceReleaseBundle, FlashMode, LiveDeviceInfo,
  OfficialDeviceSummary, OtaReleaseEntry,
} from "@/lib/flasher/types";

export interface FlasherCatalogQuery {
  device?: string | null;
  mode?: string | null;
  flavor?: string | null;
}

const MODE_PARAM_MAP: Record<string, FlashMode> = {
  clean: "clean",
  ota: "ota-update",
  "ota-update": "ota-update",
  snapshot: "cdn-snapshot",
  "cdn-snapshot": "cdn-snapshot",
  local: "local-package",
  "local-package": "local-package",
};

export const toErrorMessage = (err: unknown, fallback: string): string =>
  (err instanceof Error ? err.message.trim() : "") || fallback;

export const parseDeviceParam = (raw: string | null | undefined): string | null =>
  typeof raw === "string" ? parseCodename(raw) : null;

export function readCatalogQuery(
  params: { get: (name: string) => string | null } | null, initialQuery?: FlasherCatalogQuery
) {
  const norm = (k: keyof FlasherCatalogQuery) => {
    const raw = params?.get(k) ?? initialQuery?.[k];
    return typeof raw === "string" && !CONTROL_CHAR_PATTERN.test(raw) ? raw.trim() : "";
  };
  const m = norm("mode").toLowerCase();
  const f = norm("flavor").toLowerCase();
  return {
    device: parseDeviceParam(norm("device")),
    mode: m && Object.hasOwn(MODE_PARAM_MAP, m) ? MODE_PARAM_MAP[m] : null,
    flavor: f === "gms" ? "GMS" as const : f === "vanilla" ? "VANILLA" as const : null,
  };
}

export const findDevice = (devices: readonly OfficialDeviceSummary[], codename: string | null) => {
  const target = codename?.toLowerCase();
  return target ? (devices.find((item) => item.codename.toLowerCase() === target) ?? null) : null;
};

export const resolveCatalogDevice = (
  devices: readonly OfficialDeviceSummary[], primary: string | null, fallback: string | null
): OfficialDeviceSummary | null => findDevice(devices, primary) ?? findDevice(devices, fallback);

export function buildBundleKey(
  device: OfficialDeviceSummary | null, reloadToken: number
): string | null {
  try {
    return device ? JSON.stringify([device.codename, device.ota?.gms ?? "",
      device.ota?.vanilla ?? "", reloadToken]) : null;
  } catch {
    return JSON.stringify([device?.codename ?? "", "error", reloadToken]);
  }
}

export const buildErrorReleaseBundle = (
  device: OfficialDeviceSummary, cdnError: string
): DeviceReleaseBundle => ({
  device,
  profile: getDeviceFlashProfile(device.codename),
  gmsReleases: [],
  vanillaReleases: [],
  cdnFiles: [],
  cdnSnapshots: [],
  cdnDeltaPackages: [],
  cdnFirmwarePackages: [],
  cdnFastbootPackages: [],
  cdnPartitionImages: {},
  cdnError,
});

export function resolveAvailableFlavor(
  current: BuildFlavor, loaded: DeviceReleaseBundle
): BuildFlavor {
  const currentReleases = current === "GMS" ? loaded.gmsReleases : loaded.vanillaReleases;
  if (currentReleases.length > 0) {
    return current;
  }
  if (loaded.gmsReleases.length > 0) {
    return "GMS";
  }
  if (loaded.vanillaReleases.length > 0) {
    return "VANILLA";
  }
  return current;
}

export function resolveActiveRelease(
  bundle: DeviceReleaseBundle | null, flavor: BuildFlavor, selected: OtaReleaseEntry | null
) {
  const list = bundle ? (flavor === "GMS" ? bundle.gmsReleases : bundle.vanillaReleases) : [];
  return (selected ? list.find((e) => e.filename === selected.filename && e.id === selected.id)
    : undefined) ?? list[0] ?? null;
}

export const resolveActiveCdnFile = (
  bundle: DeviceReleaseBundle | null, selected: CdnFileEntry | null
) => (bundle && selected ? (bundle.cdnFiles.find(
  (e) => e.name === selected.name && e.absoluteUrl === selected.absoluteUrl) ?? null) : null);

export const buildFallbackLocalDevice = (live: LiveDeviceInfo | null): OfficialDeviceSummary => ({
  codename: live?.codename.trim() || live?.product.trim() || "local",
  brand: "Unofficial",
  name: live?.product.trim() || "Local Device",
  status: "unofficial",
  maintainer_ids: [],
});

export function resolveUsbSelection(
  devices: readonly OfficialDeviceSummary[], deviceParam: string | null,
  requested: OfficialDeviceSummary | null, codename: string, fallbackProduct?: string
): readonly [string | null, string | null] | null {
  const cands = [parseDeviceParam(codename), parseDeviceParam(fallbackProduct)]
    .filter((item): item is string => item !== null);
  if (deviceParam !== null && (requested !== null || devices.length === 0)) {
    const target = deviceParam.toLowerCase();
    return cands.some((name) => name.toLowerCase() === target)
      ? [requested?.codename ?? deviceParam, null] : null;
  }
  const hit = cands.reduce<OfficialDeviceSummary | null>(
    (found, name) => found ?? findDevice(devices, name), null);
  if (hit) {
    return [hit.codename, null];
  }
  if (devices.length === 0) {
    return [cands[0] ?? null, cands[1] ?? null];
  }
  return [null, null];
}
