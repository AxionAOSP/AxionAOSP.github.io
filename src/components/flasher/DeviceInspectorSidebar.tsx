// SPDX-License-Identifier: Apache-2.0
"use client";

import { useId, useState } from "react";
import {
  AlertTriangle, ChevronDown, ChevronUp, Loader2, ShieldAlert, Usb,
} from "lucide-react";
import DeviceImage from "@/components/DeviceImage";
import { formatBytes } from "@/lib/flasher/formatBytes";
import {
  formatTopologyLabel, getDeviceFlashProfile, isAbTopology,
} from "@/lib/flasher/deviceProfiles";
import type {
  DeviceFlashProfile, DeviceTopologyType, LiveDeviceInfo, OfficialDeviceSummary,
} from "@/lib/flasher/types";
import { M3E_PILL_PRIMARY_CLASS, M3E_PILL_TONAL_CLASS } from "./m3eButtonGroup";
import { PhoneMascotGraphic } from "./PhoneMascotGraphic";

type SpecRow = readonly [label: string, value: string, cls?: string];

export interface DeviceInspectorSidebarProps {
  liveDevice: LiveDeviceInfo | null;
  profile: DeviceFlashProfile | null;
  selectedDevice: OfficialDeviceSummary | null;
  devices?: readonly OfficialDeviceSummary[];
  deviceImages?: Record<string, string>;
  isConnecting: boolean;
  isRunning: boolean;
  webUsbSupported: boolean;
  awaitingAdbAuth: boolean;
  connectError?: string | null;
  mismatchedDevice?: string | null;
  onConnectUsb: () => void;
  onCancelSnapshot: () => void;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MIN_AB_SLOT_COUNT = 2;
const OFFICIAL_BANNER_BASE =
  "https://raw.githubusercontent.com/AxionAOSP/official_devices/main/OTA/Banners/devices";
const CARD = "rounded-2xl border border-white/10 bg-[var(--color-flasher-card)] p-5";
const FOCUS_RING = "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const BTN = `inline-flex items-center transition-colors cursor-pointer ` +
  `disabled:text-white/55 disabled:cursor-not-allowed ${FOCUS_RING}`;
const DEVICE_TITLE_CLS =
  "text-lg font-semibold tracking-tight text-white leading-snug text-start min-w-0 break-words";
const STAGE_CLS =
  "mx-auto flex w-full items-center justify-center rounded-2xl bg-[var(--color-flasher-stage)] " +
  "px-4 py-3";
const ASIDE_CLS =
  "lg:sticky lg:top-24 lg:max-h-[calc(100dvh-7rem)] lg:overflow-y-auto hide-scrollbar";
const CONNECT_ERROR_CLS = "rounded-xl border border-red-500/35 bg-red-500/15 px-3.5 py-2.5 " +
  "text-xs leading-relaxed text-red-300 wrap-anywhere";
const DETAILS_TOGGLE_BTN = `${BTN} min-h-11 w-full justify-between gap-2 rounded-lg text-left ` +
  "text-sm font-medium text-white/75 hover:text-white";

function toSafeHttpsUrl(rawUrl?: string | null): string | null {
  const trimmed = rawUrl && !CONTROL_CHARS.test(rawUrl) ? rawUrl.trim() : "";
  if (!trimmed) {
    return null;
  }
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:" && u.hostname && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

function resolveLiveDeviceProfile(
  liveDevice: LiveDeviceInfo, profile: DeviceFlashProfile | null
): DeviceFlashProfile | null {
  const [code, prod] = [liveDevice.codename.trim(), liveDevice.product.trim()];
  const [codeLow, prodLow] = [code.toLowerCase(), prod.toLowerCase()];
  const profLow = profile?.codename.trim().toLowerCase() ?? "";
  if (profile && profLow && (profLow === codeLow || profLow === prodLow)) {
    return profile;
  }
  const primary = code ? getDeviceFlashProfile(code) : null;
  if (primary && (primary.source === "registry" || !prod || prodLow === codeLow)) {
    return primary;
  }
  const fallback = prod ? getDeviceFlashProfile(prod) : null;
  return fallback?.source === "registry" ? fallback : primary ?? fallback;
}

function buildBootloaderRow(unlocked: boolean | null): SpecRow {
  if (unlocked === true) {
    return ["Bootloader", "Unlocked", "text-emerald-300"];
  }
  if (unlocked === false) {
    return ["Bootloader", "Locked", "text-red-300"];
  }
  return ["Bootloader", "Unknown", "text-white/75"];
}

function resolveDisplayTopology(
  dev: LiveDeviceInfo,
  liveProfile: DeviceFlashProfile | null
): DeviceTopologyType {
  if (liveProfile?.topology === "samsung-recovery-only") {
    return "samsung-recovery-only";
  }
  if (dev.detectedTopology !== "unknown") {
    return dev.detectedTopology;
  }
  return liveProfile?.topology ?? "unknown";
}

function formatInstalledBuildLabel(dev: LiveDeviceInfo): string {
  const version = dev.installedDisplayVersion || dev.installedVersion;
  if (version) {
    return dev.installedFlavor ? `${version} (${dev.installedFlavor})` : version;
  }
  return dev.installedFlavor || "Unavailable";
}

function buildDeviceSpecGroups(
  dev: LiveDeviceInfo,
  liveProfile: DeviceFlashProfile | null,
  snapshotPending: boolean
): {
  primary: SpecRow[];
  secondary: SpecRow[];
} {
  const topo = resolveDisplayTopology(dev, liveProfile);
  const installed = formatInstalledBuildLabel(dev);
  const hasAbCount = Number.isFinite(dev.slotCount) && dev.slotCount >= MIN_AB_SLOT_COUNT;
  const isAb = isAbTopology(topo) ||
    (topo === "unknown" && (hasAbCount || dev.currentSlot !== null));
  const slots = hasAbCount ? String(Math.floor(dev.slotCount)) : "Single";
  const maxTransfer = Number.isFinite(dev.maxDownloadSize) && dev.maxDownloadSize > 0
    ? formatBytes(dev.maxDownloadSize) : "Unavailable";
  const primary: SpecRow[] = [
    ["Device", dev.codename.trim() || dev.product.trim() || "Unknown", "text-white font-mono"],
    buildBootloaderRow(dev.bootloaderUnlocked),
    ["Installed", installed],
  ];
  if (isAb) {
    primary.push(["Active slot", dev.currentSlot ? dev.currentSlot.toUpperCase() : "Unknown"]);
  }
  if (snapshotPending) {
    primary.push(["Pending update", dev.snapshotUpdateStatus || "Active", "text-amber-300"]);
  }
  const secondary: SpecRow[] = [
    ["Serial", dev.serial.trim() || "Unknown", "text-white font-mono"],
    ["Partition layout", formatTopologyLabel(topo)],
    ["Slots", slots, "text-white tabular-nums"],
    ["Build ID", dev.installedIncremental || "Unavailable", "text-white font-mono"],
    ["Max transfer", maxTransfer, "text-white tabular-nums"],
  ];
  return { primary, secondary };
}

function SpecList({ rows }: { rows: SpecRow[] }) {
  const valCls = "min-w-0 truncate text-right text-sm font-medium";
  return <dl className="divide-y divide-white/[0.08]">{rows.map(([label, value, cls]) => (
    <div key={label} className="flex items-baseline justify-between gap-3 py-2.5 first:pt-0">
      <dt className="shrink-0 text-xs font-medium text-white/70">{label}</dt>
      <dd title={value} className={`${valCls} ${cls || "text-white"}`}>{value}</dd>
    </div>
  ))}</dl>;
}

function matchesDeviceCodename(device: OfficialDeviceSummary, key: string): boolean {
  return Boolean(key) && device.codename.trim().toLowerCase() === key;
}

function resolveMatchedOfficialDevice(
  connected: LiveDeviceInfo | null,
  selectedDevice: OfficialDeviceSummary | null,
  devices?: readonly OfficialDeviceSummary[]
): OfficialDeviceSummary | null {
  if (!connected) {
    return null;
  }
  const code = connected.codename.trim().toLowerCase();
  const prod = connected.product.trim().toLowerCase();
  if (!code && !prod) {
    return null;
  }
  if (selectedDevice &&
    (matchesDeviceCodename(selectedDevice, code) ||
      matchesDeviceCodename(selectedDevice, prod))) {
    return selectedDevice;
  }
  if (!devices || devices.length === 0) {
    return null;
  }
  return (code ? devices.find((device) => matchesDeviceCodename(device, code)) : undefined) ??
    (prod ? devices.find((device) => matchesDeviceCodename(device, prod)) : undefined) ?? null;
}

function findMappedDeviceImage(
  deviceImages: Record<string, string> | undefined, codename: string
): string | undefined {
  if (!deviceImages) {
    return undefined;
  }
  if (Object.hasOwn(deviceImages, codename)) {
    return deviceImages[codename];
  }
  const lower = codename.trim().toLowerCase();
  if (!lower) {
    return undefined;
  }
  if (Object.hasOwn(deviceImages, lower)) {
    return deviceImages[lower];
  }
  const matchedKey = Object.keys(deviceImages)
    .find((key) => key.trim().toLowerCase() === lower);
  return matchedKey ? deviceImages[matchedKey] : undefined;
}

function buildDevicePhotoSources(
  device: OfficialDeviceSummary, deviceImages?: Record<string, string>
): string[] {
  const mappedImage = findMappedDeviceImage(deviceImages, device.codename);
  const candidates = [
    `${OFFICIAL_BANNER_BASE}/${encodeURIComponent(device.codename)}.webp`,
    mappedImage, device.images?.banner, device.images?.fallback,
  ];
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const candidate of candidates) {
    const safeUrl = toSafeHttpsUrl(candidate);
    if (safeUrl && !seen.has(safeUrl)) {
      seen.add(safeUrl);
      sources.push(safeUrl);
    }
  }
  return sources;
}

function DeviceVisualStage(props: {
  connected: boolean;
  matchedDevice: OfficialDeviceSummary | null;
  deviceImages?: Record<string, string>;
}) {
  const photoSources = props.matchedDevice
    ? buildDevicePhotoSources(props.matchedDevice, props.deviceImages) : [];
  const imageKey = props.matchedDevice
    ? `${props.matchedDevice.codename}:${photoSources.join("|")}` : "";
  return (
    <div className={STAGE_CLS}>
      <div className="relative flex h-40 w-24 sm:h-44 sm:w-28 items-center justify-center">
        {props.matchedDevice && photoSources.length > 0 ? (
          <DeviceImage
            key={imageKey}
            sources={photoSources}
            alt={props.matchedDevice.name}
            className="object-contain text-transparent"
            fallback={<PhoneMascotGraphic connected={props.connected} />}
          />
        ) : (
          <PhoneMascotGraphic connected={props.connected} />
        )}
      </div>
    </div>
  );
}

function DisconnectedView(props: DeviceInspectorSidebarProps) {
  const { webUsbSupported, isConnecting, isRunning, onConnectUsb } = props;
  const errorText = props.connectError?.trim() || null;
  const wrongName = props.mismatchedDevice?.trim() || null;
  const deviceName = props.selectedDevice?.name.trim() || "";
  const mismatchText = wrongName
    ? deviceName
      ? `${deviceName} not detected. Are you sure the plugged-in device is ${deviceName}?`
      : "Device not detected. Are you sure the right phone is plugged in?"
    : null;
  const alertText = errorText ?? mismatchText;
  const Icon = isConnecting ? Loader2 : Usb;
  const iconCls = `h-4 w-4 shrink-0${isConnecting ? " animate-spin" : ""}`;
  return <div className="space-y-3">
    {webUsbSupported ? <button type="button" disabled={isConnecting || isRunning}
      onClick={onConnectUsb} className={`${M3E_PILL_PRIMARY_CLASS} w-full`}>
      <Icon className={iconCls} aria-hidden="true" />
      {isConnecting ? "Checking device..." : "Check device"}
    </button> : <p className="text-sm text-white/80">
      Use Chrome, Edge, or Brave to flash over USB.
    </p>}
    {alertText && <div role="alert" className={CONNECT_ERROR_CLS}>{alertText}</div>}
    <p className="text-sm leading-relaxed text-white/75">
      Make sure your device{"'"}s bootloader is unlocked and connected to fastboot or recovery
      with adb/fastboot enabled.
    </p>
  </div>;
}

function ConnectedBody(props: DeviceInspectorSidebarProps & { liveDevice: LiveDeviceInfo }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const pending = props.liveDevice.snapshotUpdateStatus === "snapshotted" ||
    props.liveDevice.snapshotUpdateStatus === "merging";
  const busy = props.isRunning || props.isConnecting;
  const liveProfile = resolveLiveDeviceProfile(props.liveDevice, props.profile);
  const { primary, secondary } = buildDeviceSpecGroups(props.liveDevice, liveProfile, pending);
  const DetailsChevron = detailsOpen ? ChevronUp : ChevronDown;
  return <div className="space-y-4">
    <div className="space-y-2">
      <SpecList rows={primary} />
      <button type="button" aria-expanded={detailsOpen}
        aria-controls={detailsOpen ? detailsId : undefined}
        className={DETAILS_TOGGLE_BTN} onClick={() => setDetailsOpen((prev) => !prev)}>
        <span>More details</span>
        <DetailsChevron className="h-4 w-4 shrink-0 text-white/70" aria-hidden="true" />
      </button>
      {detailsOpen && <div id={detailsId} className="border-t border-white/[0.08] pt-2.5">
        <SpecList rows={secondary} />
      </div>}
    </div>
    {pending && <button type="button" disabled={busy} onClick={props.onCancelSnapshot}
      className={`${M3E_PILL_TONAL_CLASS} w-full`}>
      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
      Cancel pending update
    </button>}
  </div>;
}

export function DeviceInspectorSidebar(props: DeviceInspectorSidebarProps) {
  const connected =
    props.liveDevice && props.liveDevice.mode !== "disconnected" ? props.liveDevice : null;
  const displayDevice = connected
    ? resolveMatchedOfficialDevice(connected, props.selectedDevice, props.devices)
    : props.selectedDevice;
  const deviceTitle = displayDevice ? displayDevice.name : "Unsupported";
  const rawSub = connected
    ? (connected.codename.trim() || connected.product.trim())
    : (displayDevice?.codename.trim() ?? "");
  const subtitle = rawSub && rawSub.toLowerCase() !== deviceTitle.toLowerCase() ? rawSub : null;
  return <aside data-lenis-prevent className={ASIDE_CLS}>
    <section className={`${CARD} space-y-4`}>
      <div className="px-1 text-start">
        <h2 className={DEVICE_TITLE_CLS}>{deviceTitle}</h2>
        {subtitle && (
          <p className="text-xs font-mono text-[var(--color-flasher-selected-disabled-text)] mt-0.5 text-start break-all">
            {subtitle}
          </p>
        )}
        {!connected && displayDevice && (
          <p className="text-xs font-medium text-[var(--color-flasher-selected-disabled-text)] mt-1 text-start">
            Device not connected</p>
        )}
      </div>
      <DeviceVisualStage connected={connected !== null} matchedDevice={displayDevice}
        deviceImages={props.deviceImages} />
      {props.awaitingAdbAuth && <div role="status" aria-live="polite"
        className="rounded-xl bg-amber-500/12 p-4 flex items-start gap-3">
        <ShieldAlert className="h-5 w-5 shrink-0 text-amber-300 mt-0.5" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-amber-200">
            Approve USB debugging on your phone</p>
          <p className="text-sm text-white/80">Tap Allow on your phone to connect.</p>
        </div>
      </div>}
      {connected ? <ConnectedBody {...props} liveDevice={connected} />
        : <DisconnectedView {...props} />}
    </section>
  </aside>;
}

export default DeviceInspectorSidebar;
