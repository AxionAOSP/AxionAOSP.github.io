// SPDX-License-Identifier: Apache-2.0
"use client";

import {
  useId, useRef, type Dispatch, type KeyboardEvent, type SetStateAction,
} from "react";
import OfficialReleaseMode from "@/components/flasher/OfficialReleaseMode";
import CdnSnapshotMode from "@/components/flasher/CdnSnapshotMode";
import LocalPackageMode from "@/components/flasher/LocalPackageMode";
import {
  M3E_GROUP_4_CLASS, m3eConnectedSegmentClass,
} from "@/components/flasher/m3eButtonGroup";
import { resolveEffectiveTopology } from "@/lib/flasher/plannerChecks";
import type {
  BuildFlavor, CdnFileEntry, DeviceFlashProfile, DeviceReleaseBundle, DeviceTopologyType,
  FlashMode, LiveDeviceInfo, LocalPackageSelection, OfficialDeviceSummary, OtaReleaseEntry,
  SlotFlashPolicy,
} from "@/lib/flasher/types";

export interface ModeAndReleasePanelProps {
  mode: FlashMode;
  onModeChange: (mode: FlashMode) => void;
  selectedDevice: OfficialDeviceSummary | null;
  profile: DeviceFlashProfile | null;
  liveDevice: LiveDeviceInfo | null;
  bundle: DeviceReleaseBundle | null;
  bundleLoading: boolean;
  flavor: BuildFlavor;
  onFlavorChange: (flavor: BuildFlavor) => void;
  selectedRelease: OtaReleaseEntry | null;
  onSelectRelease: (release: OtaReleaseEntry) => void;
  customReleaseOverride: OtaReleaseEntry | null;
  onCustomReleaseChange: (release: OtaReleaseEntry | null) => void;
  preferDelta: boolean;
  onPreferDeltaChange: (value: boolean) => void;
  includeFirmwareOta: boolean;
  onIncludeFirmwareOtaChange: (value: boolean) => void;
  wipeSuper: boolean;
  onWipeSuperChange: (value: boolean) => void;
  slotOverride: SlotFlashPolicy | "auto";
  onSlotOverrideChange: (value: SlotFlashPolicy | "auto") => void;
  selectedCdnFile: CdnFileEntry | null;
  onSelectCdnFile: (file: CdnFileEntry) => void;
  localPackages: LocalPackageSelection[];
  onLocalPackagesChange: Dispatch<SetStateAction<LocalPackageSelection[]>>;
  failedDeltaIds: ReadonlySet<string>;
  onRefreshBundle: () => void;
  disabled: boolean;
  hasConnectedDevice?: boolean;
  webUsbSupported?: boolean;
}

interface ModeTabListProps {
  idPrefix: string;
  panelId: string;
  mode: FlashMode;
  disabled: boolean;
  onSelectMode: (nextMode: FlashMode) => void;
}

interface FlashModeOption {
  id: FlashMode;
  label: string;
}

const FLASH_MODE_OPTIONS: ReadonlyArray<FlashModeOption> = [
  { id: "clean", label: "Clean install" },
  { id: "ota-update", label: "Update" },
  { id: "cdn-snapshot", label: "Snapshots" },
  { id: "local-package", label: "Local files" },
];

const SECTION_BASE_CLASS =
  "rounded-2xl border bg-[var(--color-flasher-card)] p-5 space-y-5";
const SECTION_CONNECTED_CLASS = `${SECTION_BASE_CLASS} border-white/10`;
const SECTION_DISCONNECTED_CLASS = `${SECTION_BASE_CLASS} border-white/[0.06]`;
const DISCONNECTED_PROMPT = "Connect your phone and select Check device to continue.";
const UNSUPPORTED_BROWSER_PROMPT =
  "WebUSB is not available in this browser. " +
  "Open this page in a supported browser to connect your phone.";

function getNextModeIndex(currentIndex: number, key: string, count: number): number | null {
  if (key === "ArrowRight") {
    return (currentIndex + 1) % count;
  }
  if (key === "ArrowLeft") {
    return (currentIndex - 1 + count) % count;
  }
  if (key === "Home") {
    return 0;
  }
  if (key === "End") {
    return count - 1;
  }
  return null;
}

function handleModeTabKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  index: number,
  disabled: boolean,
  tabs: ReadonlyArray<HTMLButtonElement | null>,
  onSelectMode: (nextMode: FlashMode) => void
): void {
  if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }
  const nextIndex = getNextModeIndex(index, event.key, FLASH_MODE_OPTIONS.length);
  if (nextIndex === null) {
    return;
  }
  event.preventDefault();
  tabs[nextIndex]?.focus();
  onSelectMode(FLASH_MODE_OPTIONS[nextIndex].id);
}

function ModeTabList(props: ModeTabListProps) {
  const { idPrefix, panelId, mode, disabled, onSelectMode } = props;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  return (
    <div role="tablist" aria-label="Flashing mode" aria-orientation="horizontal"
      className={M3E_GROUP_4_CLASS}>
      {FLASH_MODE_OPTIONS.map((option, index) => {
        const active = mode === option.id;
        return (
          <button key={option.id} id={`${idPrefix}-tab-${option.id}`} type="button" role="tab"
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            aria-selected={active} aria-controls={panelId} tabIndex={active ? 0 : -1}
            disabled={disabled} onClick={() => onSelectMode(option.id)}
            onKeyDown={(event) => {
              handleModeTabKeyDown(event, index, disabled, tabRefs.current, onSelectMode);
            }}
            className={m3eConnectedSegmentClass({
              index, count: FLASH_MODE_OPTIONS.length, selected: active,
              responsiveGrid: "2x2-to-4",
            })}>
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function renderActiveModePanel(
  props: ModeAndReleasePanelProps,
  activeLive: LiveDeviceInfo | null,
  effectiveTopology: DeviceTopologyType,
  onModeSelect: (nextMode: FlashMode) => void
) {
  if (props.mode === "clean" || props.mode === "ota-update") {
    return (
      <OfficialReleaseMode
        mode={props.mode}
        selectedDevice={props.selectedDevice}
        profile={props.profile}
        liveDevice={activeLive}
        bundle={props.bundle}
        bundleLoading={props.bundleLoading}
        flavor={props.flavor}
        selectedRelease={props.selectedRelease}
        customReleaseOverride={props.customReleaseOverride}
        preferDelta={props.preferDelta}
        includeFirmwareOta={props.includeFirmwareOta}
        wipeSuper={props.wipeSuper}
        slotOverride={props.slotOverride}
        localPackages={props.localPackages}
        failedDeltaIds={props.failedDeltaIds}
        effectiveTopology={effectiveTopology}
        disabled={props.disabled}
        onModeChange={onModeSelect}
        onFlavorChange={props.onFlavorChange}
        onSelectRelease={props.onSelectRelease}
        onCustomReleaseChange={props.onCustomReleaseChange}
        onPreferDeltaChange={props.onPreferDeltaChange}
        onIncludeFirmwareOtaChange={props.onIncludeFirmwareOtaChange}
        onWipeSuperChange={props.onWipeSuperChange}
        onSlotOverrideChange={props.onSlotOverrideChange}
      />
    );
  }
  if (props.mode === "cdn-snapshot") {
    return (
      <CdnSnapshotMode
        selectedDevice={props.selectedDevice}
        bundle={props.bundle}
        bundleLoading={props.bundleLoading}
        selectedCdnFile={props.selectedCdnFile}
        onSelectCdnFile={props.onSelectCdnFile}
        customReleaseOverride={props.customReleaseOverride}
        onCustomReleaseChange={props.onCustomReleaseChange}
        onSwitchToMode={onModeSelect}
        onRefreshBundle={props.onRefreshBundle}
        disabled={props.disabled}
      />
    );
  }
  return (
    <LocalPackageMode
      localPackages={props.localPackages}
      onLocalPackagesChange={props.onLocalPackagesChange}
      disabled={props.disabled}
    />
  );
}

export function ModeAndReleasePanel(props: ModeAndReleasePanelProps) {
  const { mode, onModeChange, profile, liveDevice, disabled } = props;
  const hasConnectedDevice = props.hasConnectedDevice ?? true;
  const webUsbSupported = props.webUsbSupported ?? true;
  const controlsDisabled = disabled || !hasConnectedDevice;
  const idPrefix = useId();
  const headingId = `${idPrefix}-heading`;
  const panelId = `${idPrefix}-panel`;
  const activeLive = liveDevice && liveDevice.mode !== "disconnected" ? liveDevice : null;
  const effectiveTopology: DeviceTopologyType = profile
    ? resolveEffectiveTopology(profile, activeLive)
    : "unknown";
  const handleModeSelect = (nextMode: FlashMode) => {
    if (controlsDisabled || nextMode === mode) {
      return;
    }
    onModeChange(nextMode);
  };
  const sectionClass = hasConnectedDevice ? SECTION_CONNECTED_CLASS : SECTION_DISCONNECTED_CLASS;
  const headingClass = hasConnectedDevice
    ? "text-base font-semibold text-white" : "text-base font-semibold text-white/60";
  const emptyMessage = webUsbSupported ? DISCONNECTED_PROMPT : UNSUPPORTED_BROWSER_PROMPT;
  return (
    <section aria-labelledby={headingId} className={sectionClass}>
      <h2 id={headingId} className={headingClass}>Build</h2>
      <ModeTabList idPrefix={idPrefix} panelId={panelId} mode={mode}
        disabled={controlsDisabled} onSelectMode={handleModeSelect} />
      <div id={panelId} role="tabpanel" aria-labelledby={`${idPrefix}-tab-${mode}`}>
        {hasConnectedDevice
          ? renderActiveModePanel(props, activeLive, effectiveTopology, handleModeSelect)
          : (
            <p className="text-sm text-[var(--color-flasher-selected-disabled-text)]">
              {emptyMessage}
            </p>
          )}
      </div>
    </section>
  );
}

export default ModeAndReleasePanel;
