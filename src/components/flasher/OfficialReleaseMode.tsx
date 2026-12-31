// SPDX-License-Identifier: Apache-2.0
"use client";

import { useId, useMemo } from "react";
import { CleanInstallOptions } from "@/components/flasher/CleanInstallOptions";
import {
  buildVersionBtnClass, formatEpochDate, formatKnownBytes, ReleaseMetaGrid,
} from "@/components/flasher/OfficialReleaseControls";
import { OtaDeltaOptions } from "@/components/flasher/OtaDeltaOptions";
import {
  M3E_GROUP_2_CLASS, M3E_PILL_TONAL_CLASS, m3eConnectedSegmentClass,
} from "@/components/flasher/m3eButtonGroup";
import { evaluateOtaMatch } from "@/lib/flasher/otaMatch";
import type {
  BuildFlavor, CdnFileEntry, DeviceFlashProfile, DeviceReleaseBundle,
  DeviceTopologyType, FlashMode, LiveDeviceInfo, LocalPackageSelection,
  OfficialDeviceSummary, OtaReleaseEntry, SlotFlashPolicy,
} from "@/lib/flasher/types";

export interface OfficialReleaseModeProps {
  mode: FlashMode;
  selectedDevice: OfficialDeviceSummary | null;
  profile: DeviceFlashProfile | null;
  liveDevice: LiveDeviceInfo | null;
  bundle: DeviceReleaseBundle | null;
  bundleLoading: boolean;
  flavor: BuildFlavor;
  selectedRelease: OtaReleaseEntry | null;
  customReleaseOverride: OtaReleaseEntry | null;
  preferDelta: boolean;
  includeFirmwareOta: boolean;
  wipeSuper: boolean;
  slotOverride: SlotFlashPolicy | "auto";
  localPackages: LocalPackageSelection[];
  failedDeltaIds: ReadonlySet<string>;
  effectiveTopology: DeviceTopologyType;
  disabled: boolean;
  onModeChange: (mode: FlashMode) => void;
  onFlavorChange: (flavor: BuildFlavor) => void;
  onSelectRelease: (release: OtaReleaseEntry) => void;
  onCustomReleaseChange: (release: OtaReleaseEntry | null) => void;
  onPreferDeltaChange: (value: boolean) => void;
  onIncludeFirmwareOtaChange: (value: boolean) => void;
  onWipeSuperChange: (value: boolean) => void;
  onSlotOverrideChange: (value: SlotFlashPolicy | "auto") => void;
}

interface ReleaseSummaryProps {
  idPrefix: string;
  release: OtaReleaseEntry;
  releases: OtaReleaseEntry[];
  customOverride: boolean;
  disabled: boolean;
  onSelectRelease: (release: OtaReleaseEntry) => void;
  onClearCustom: () => void;
}

const EMPTY_CDN_IMAGES: Record<string, CdnFileEntry> = {};
const CARD_CLASS = "rounded-xl bg-white/[0.03]";
const BORDER_TOP_CLASS = "border-t border-[var(--color-axion-border)]";
const HEADING_CLASS = "text-base font-semibold text-white";
const LABEL_CLASS = "text-sm font-medium text-white";
const WRAP_ROW_CLASS = "flex flex-wrap items-center";
const DISABLED_CLASS = "disabled:opacity-45 disabled:cursor-not-allowed";
const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const ACTION_LINK_CLASS =
  "min-h-[44px] sm:min-h-[36px] inline-flex items-center rounded-lg px-2.5 text-sm font-medium " +
  "text-[var(--color-flasher-primary)] enabled:hover:underline cursor-pointer " +
  `transition-colors motion-reduce:transition-none ${FOCUS_RING_CLASS} ${DISABLED_CLASS}`;
const FLAVORS: ReadonlyArray<readonly [BuildFlavor, string]> = [
  ["GMS", "GMS"],
  ["VANILLA", "Vanilla"],
];

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function getMatchedLiveDevice(
  liveDevice: LiveDeviceInfo | null,
  codename: string,
): LiveDeviceInfo | null {
  if (!liveDevice) {
    return null;
  }
  const target = normalize(codename);
  const detected = normalize(liveDevice.codename);
  const product = normalize(liveDevice.product);
  if (detected === target || product === target) {
    return liveDevice;
  }
  if (!detected && !product && liveDevice.mode === "adb-sideload") {
    return liveDevice;
  }
  return null;
}

function FlavorSelector(props: {
  idPrefix: string;
  flavor: BuildFlavor;
  hasGms: boolean;
  hasVanilla: boolean;
  disabled: boolean;
  onFlavorChange: (flavor: BuildFlavor) => void;
}) {
  const { idPrefix, flavor, hasGms, hasVanilla, disabled, onFlavorChange } = props;
  const labelId = `${idPrefix}-build-flavor-label`;
  const missingCurrent = (flavor === "GMS" && !hasGms) || (flavor === "VANILLA" && !hasVanilla);
  const alternateFlavor: BuildFlavor | null = flavor === "GMS" && hasVanilla
    ? "VANILLA"
    : flavor === "VANILLA" && hasGms
      ? "GMS"
      : null;
  return (
    <div className="space-y-2.5">
      <div className={`${WRAP_ROW_CLASS} justify-between gap-2`}>
        <span id={labelId} className={LABEL_CLASS}>Variant</span>
        <div
          role="group"
          aria-labelledby={labelId}
          className={`${M3E_GROUP_2_CLASS} w-full sm:w-auto sm:inline-grid`}
        >
          {FLAVORS.map(([value, label], index) => {
            const selected = flavor === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={selected}
                disabled={disabled}
                onClick={() => onFlavorChange(value)}
                className={m3eConnectedSegmentClass({
                  index,
                  count: FLAVORS.length,
                  selected,
                  responsiveGrid: "row",
                })}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
      {missingCurrent && alternateFlavor ? (
        <div className={`${WRAP_ROW_CLASS} justify-between gap-3 ${CARD_CLASS} px-3.5 py-2.5`}>
          <p className="text-sm text-white/80">
            No {flavor === "GMS" ? "GMS" : "Vanilla"} build is available for this phone.
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onFlavorChange(alternateFlavor)}
            className={ACTION_LINK_CLASS}
          >
            Switch to {alternateFlavor === "GMS" ? "GMS" : "Vanilla"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ReleaseSummary(props: ReleaseSummaryProps) {
  const { idPrefix, release, releases, customOverride, disabled, onSelectRelease, onClearCustom } =
    props;
  const labelId = `${idPrefix}-release-build-label`;
  const size = formatKnownBytes(release.size);
  const metaPairs: Array<readonly [string, string]> = [
    ["File", release.filename],
    ["Date", formatEpochDate(release.datetime)],
  ];
  if (size) {
    metaPairs.push(["Size", size]);
  }
  return (
    <div className={`${CARD_CLASS} p-4 space-y-3`}>
      <div className={`${WRAP_ROW_CLASS} justify-between gap-2`}>
        <div className={`${WRAP_ROW_CLASS} gap-2`}>
          <h3 className={HEADING_CLASS}>AxionOS {release.version}</h3>
          {customOverride ? (
            <span className="rounded-full bg-[var(--color-flasher-primary)]/15 px-2.5 py-0.5 text-xs font-medium text-[var(--color-flasher-primary)]">
              Custom URL
            </span>
          ) : null}
        </div>
        {customOverride ? (
          <button
            type="button"
            disabled={disabled}
            onClick={onClearCustom}
            className={ACTION_LINK_CLASS}
          >
            Clear
          </button>
        ) : null}
      </div>
      <ReleaseMetaGrid pairs={metaPairs} />
      {!customOverride && releases.length > 1 ? (
        <div className={`space-y-2 pt-3 ${BORDER_TOP_CLASS}`}>
          <span id={labelId} className="text-xs font-medium text-white/75 block">
            Release version
          </span>
          <div
            role="group"
            aria-labelledby={labelId}
            data-lenis-prevent
            className="flex flex-wrap gap-2 max-h-44 overflow-y-auto"
          >
            {releases.map((entry) => {
              const entrySize = formatKnownBytes(entry.size);
              const active = release.filename === entry.filename && release.id === entry.id;
              const label =
                `${entry.version} (${formatEpochDate(entry.datetime)})` +
                (entrySize ? ` · ${entrySize}` : "");
              return (
                <button
                  key={`${entry.filename}-${entry.datetime}-${entry.id}`}
                  type="button"
                  aria-pressed={active}
                  disabled={disabled}
                  onClick={() => onSelectRelease(entry)}
                  className={buildVersionBtnClass(active)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function EmptyReleaseState(props: {
  codename?: string;
  flavor: BuildFlavor;
  disabled: boolean;
  onModeChange: (mode: FlashMode) => void;
}) {
  if (!props.codename) {
    return (
      <div
        className={
          `${CARD_CLASS} px-4 py-5 flex flex-col sm:flex-row sm:items-center ` +
          "justify-between gap-3"
        }
      >
        <p className="text-sm text-white/80">
          No official builds are available for this phone. Switch to Local files to flash a package
          from your computer.
        </p>
        <button
          type="button"
          disabled={props.disabled}
          onClick={() => props.onModeChange("local-package")}
          className={`${M3E_PILL_TONAL_CLASS} shrink-0`}
        >
          Use local files instead
        </button>
      </div>
    );
  }
  const fallbackActions: ReadonlyArray<readonly [FlashMode, string]> = [
    ["cdn-snapshot", "Browse Snapshots"],
    ["local-package", "Use Local files"],
  ];
  return (
    <div role="status" className={`${CARD_CLASS} px-4 py-4 space-y-3`}>
      <p className="text-sm text-white/80">
        No official {props.flavor === "GMS" ? "GMS" : "Vanilla"} build is available for{" "}
        <span className="font-mono text-white">{props.codename}</span>.
      </p>
      <div className={`${M3E_GROUP_2_CLASS} w-full sm:w-auto sm:inline-grid`}>
        {fallbackActions.map(([target, label], index) => (
          <button
            key={target}
            type="button"
            disabled={props.disabled}
            onClick={() => props.onModeChange(target)}
            className={m3eConnectedSegmentClass({
              index,
              count: fallbackActions.length,
              selected: false,
              responsiveGrid: "row",
            })}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function OfficialReleaseMode(props: OfficialReleaseModeProps) {
  const idPrefix = useId();
  const { bundle, selectedDevice, selectedRelease, flavor, mode, disabled } = props;
  const activeRelease = props.customReleaseOverride ?? selectedRelease;
  const matchedLive = selectedDevice
    ? getMatchedLiveDevice(props.liveDevice, selectedDevice.codename)
    : null;
  const evaluation = useMemo(() => {
    if (mode !== "ota-update" || !selectedDevice || !activeRelease) {
      return null;
    }
    return evaluateOtaMatch(matchedLive, activeRelease, props.failedDeltaIds);
  }, [mode, selectedDevice, activeRelease, matchedLive, props.failedDeltaIds]);

  if (!selectedDevice) {
    return (
      <EmptyReleaseState
        flavor={flavor}
        disabled={disabled}
        onModeChange={props.onModeChange}
      />
    );
  }
  const hasGms = bundle
    ? bundle.gmsReleases.length > 0
    : Boolean(selectedDevice.ota?.gms?.trim());
  const hasVanilla = bundle
    ? bundle.vanillaReleases.length > 0
    : Boolean(selectedDevice.ota?.vanilla?.trim());
  const releases = flavor === "GMS" ? (bundle?.gmsReleases ?? []) : (bundle?.vanillaReleases ?? []);
  return (
    <div className="space-y-4">
      <FlavorSelector
        idPrefix={idPrefix}
        flavor={flavor}
        hasGms={hasGms}
        hasVanilla={hasVanilla}
        disabled={disabled}
        onFlavorChange={props.onFlavorChange}
      />
      {props.bundleLoading ? (
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading builds"
          className={`${CARD_CLASS} p-4 space-y-3 animate-pulse motion-reduce:animate-none`}
        >
          <div className="h-5 w-40 rounded-md bg-white/[0.08]" />
          <div className={`h-10 rounded bg-white/[0.06] ${BORDER_TOP_CLASS}`} />
        </div>
      ) : activeRelease ? (
        <>
          <ReleaseSummary
            idPrefix={idPrefix}
            release={activeRelease}
            releases={releases}
            customOverride={props.customReleaseOverride !== null}
            disabled={disabled}
            onSelectRelease={props.onSelectRelease}
            onClearCustom={() => props.onCustomReleaseChange(null)}
          />
          {mode === "ota-update" && evaluation ? (
            <OtaDeltaOptions
              selectedCodename={selectedDevice.codename}
              liveDevice={props.liveDevice}
              matchedLive={matchedLive}
              release={activeRelease}
              evaluation={evaluation}
              preferDelta={props.preferDelta}
              includeFirmwareOta={props.includeFirmwareOta}
              disabled={disabled}
              onPreferDeltaChange={props.onPreferDeltaChange}
              onIncludeFirmwareOtaChange={props.onIncludeFirmwareOtaChange}
            />
          ) : props.profile ? (
            <CleanInstallOptions
              release={activeRelease}
              profile={props.profile}
              cdnImages={bundle?.cdnPartitionImages ?? EMPTY_CDN_IMAGES}
              localPackages={props.localPackages}
              effectiveTopology={props.effectiveTopology}
              includeFirmwareOta={props.includeFirmwareOta}
              onIncludeFirmwareOtaChange={props.onIncludeFirmwareOtaChange}
              wipeSuper={props.wipeSuper}
              onWipeSuperChange={props.onWipeSuperChange}
              slotOverride={props.slotOverride}
              onSlotOverrideChange={props.onSlotOverrideChange}
              disabled={disabled}
            />
          ) : null}
        </>
      ) : (
        <EmptyReleaseState
          codename={selectedDevice.codename}
          flavor={flavor}
          disabled={disabled}
          onModeChange={props.onModeChange}
        />
      )}
    </div>
  );
}
