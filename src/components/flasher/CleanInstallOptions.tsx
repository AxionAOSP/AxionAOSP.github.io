// SPDX-License-Identifier: Apache-2.0
"use client";

import { useId, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown } from "lucide-react";
import {
  FlasherToggleSwitch, formatFirmwareOtaDescription, formatKnownBytes,
} from "@/components/flasher/OfficialReleaseControls";
import { isAbTopology } from "@/lib/flasher/deviceProfiles";
import {
  findCdnPartitionImage, findLocalPartitionPackage, isDynamicTopology,
  resolveEffectiveSlotPolicy,
} from "@/lib/flasher/plannerChecks";
import type {
  BootstrapPartitionSpec, CdnFileEntry, DeviceFlashProfile, DeviceTopologyType,
  LocalPackageSelection, OtaReleaseEntry, SlotFlashPolicy,
} from "@/lib/flasher/types";

export interface CleanInstallOptionsProps {
  release: OtaReleaseEntry;
  profile: DeviceFlashProfile;
  cdnImages: Record<string, CdnFileEntry>;
  localPackages: LocalPackageSelection[];
  effectiveTopology: DeviceTopologyType;
  includeFirmwareOta: boolean;
  onIncludeFirmwareOtaChange: (value: boolean) => void;
  wipeSuper: boolean;
  onWipeSuperChange: (value: boolean) => void;
  slotOverride: SlotFlashPolicy | "auto";
  onSlotOverrideChange: (value: SlotFlashPolicy | "auto") => void;
  disabled: boolean;
}

interface BootstrapRowProps {
  spec: BootstrapPartitionSpec;
  slotPolicy: SlotFlashPolicy;
  local?: LocalPackageSelection;
  cdn?: CdnFileEntry;
}

interface AdvancedSectionProps {
  idPrefix: string;
  showSlot: boolean;
  showWipe: boolean;
  wipeDesc: string;
  slotOverride: SlotFlashPolicy | "auto";
  onSlotOverrideChange: (value: SlotFlashPolicy | "auto") => void;
  wipeSuper: boolean;
  onWipeSuperChange: (value: boolean) => void;
  disabled: boolean;
  open: boolean;
  onToggle: () => void;
}

const CARD_CLASS = "rounded-xl bg-white/[0.03]";
const BORDER_TOP_CLASS = "border-t border-[var(--color-axion-border)]";
const HEADING_CLASS = "text-base font-semibold text-white";
const LABEL_CLASS = "text-sm font-medium text-white";
const DISABLED_CLASS = "disabled:opacity-45 disabled:cursor-not-allowed";
const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const DISCLOSURE_BTN_CLASS =
  "inline-flex items-center gap-2 min-h-[44px] sm:min-h-[36px] px-2 py-1.5 rounded-lg " +
  "text-sm font-medium text-white/80 enabled:hover:text-white cursor-pointer " +
  `transition-colors motion-reduce:transition-none ${FOCUS_RING_CLASS} ${DISABLED_CLASS}`;
const SELECT_CLASS =
  "w-full sm:max-w-xs min-h-[44px] sm:min-h-[38px] rounded-lg bg-[var(--color-axion-bg)] " +
  `border border-white/15 px-3 py-2 text-sm text-white cursor-pointer ${FOCUS_RING_CLASS} ` +
  DISABLED_CLASS;
const LIST_BOX_CLASS =
  "rounded-xl bg-[var(--color-axion-bg)] border border-[var(--color-axion-border)] " +
  "divide-y divide-white/[0.07]";
const SLOT_OPTIONS: ReadonlyArray<readonly [SlotFlashPolicy | "auto", string]> = [
  ["auto", "Auto (recommended)"],
  ["active", "Active slot"],
  ["all", "Both slots (A & B)"],
  ["a", "Slot A"],
  ["b", "Slot B"],
];
const SLOT_BADGES: Readonly<Record<SlotFlashPolicy, string>> = {
  all: "All slots",
  "ab-suffix": "Slots A + B",
  active: "Active slot",
  a: "Slot A",
  b: "Slot B",
  none: "Single slot",
};

function formatPartitionSource(
  spec: BootstrapPartitionSpec,
  local?: LocalPackageSelection,
  cdn?: CdnFileEntry,
): string {
  const label = local ? "Local file ready" : cdn ? "Available" : null;
  const size = formatKnownBytes(local ? local.file.size : cdn?.size);
  if (label) {
    return `${label}${size ? ` · ${size}` : ""}`;
  }
  return (
    `Not hosted here. Add ${spec.filename} under Local files, or boot your existing ` +
    "recovery manually."
  );
}

function findBootstrapMatches(
  spec: BootstrapPartitionSpec,
  cdnImages: Record<string, CdnFileEntry>,
  localPackages: LocalPackageSelection[],
): {
  local?: LocalPackageSelection;
  cdn?: CdnFileEntry;
} {
  const local = findLocalPartitionPackage(localPackages, spec.partition, spec.filename);
  if (local) {
    return { local };
  }
  return { cdn: findCdnPartitionImage(cdnImages, spec.partition, spec.filename) };
}

function BootstrapRow({ spec, slotPolicy, local, cdn }: BootstrapRowProps) {
  const ready = local !== undefined || cdn !== undefined;
  const Icon = ready ? CheckCircle2 : AlertCircle;
  const iconTone = ready ? "text-emerald-400" : "text-amber-300";
  return (
    <div className="px-3.5 py-2.5 flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-start gap-2.5 min-w-0 flex-1">
        <Icon aria-hidden="true" className={`w-4 h-4 shrink-0 mt-0.5 ${iconTone}`} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`font-mono ${LABEL_CLASS}`}>{spec.partition}</span>
            <span className="font-mono text-xs text-white/70 wrap-anywhere">{spec.filename}</span>
          </div>
          <p className="text-xs text-white/75 mt-0.5 wrap-anywhere">
            {formatPartitionSource(spec, local, cdn)}
          </p>
        </div>
      </div>
      <span className="shrink-0 rounded-md bg-white/[0.07] px-2 py-0.5 text-xs text-white/80">
        {SLOT_BADGES[slotPolicy]}
      </span>
    </div>
  );
}

function useAdvancedDisclosure(hasActiveOption: boolean): readonly [boolean, () => void] {
  const [expanded, setExpanded] = useState(hasActiveOption);
  const [prevActive, setPrevActive] = useState(hasActiveOption);
  if (prevActive !== hasActiveOption) {
    setPrevActive(hasActiveOption);
    if (hasActiveOption && !expanded) {
      setExpanded(true);
    }
  }
  return [expanded, () => setExpanded((open) => !open)];
}

function AdvancedSection(props: AdvancedSectionProps) {
  const panelId = `${props.idPrefix}-advanced-panel`;
  const slotSelectId = `${props.idPrefix}-partition-slot-select`;
  const slotDescId = `${props.idPrefix}-partition-slot-desc`;
  const wipeToggleId = `${props.idPrefix}-wipe-super-toggle`;
  const chevronClass = `w-4 h-4 shrink-0 transition-transform motion-reduce:transition-none ${
    props.open ? "rotate-180" : ""
  }`;
  const handleSlotChange = (value: string) => {
    const matched = SLOT_OPTIONS.find(([opt]) => opt === value)?.[0];
    if (matched) {
      props.onSlotOverrideChange(matched);
    }
  };
  return (
    <div className="pt-2 space-y-1">
      <button
        type="button"
        aria-expanded={props.open}
        aria-controls={props.open ? panelId : undefined}
        disabled={props.disabled}
        onClick={props.onToggle}
        className={DISCLOSURE_BTN_CLASS}
      >
        <ChevronDown aria-hidden="true" className={chevronClass} />
        <span>Advanced options</span>
      </button>
      {props.open ? (
        <div id={panelId} className="divide-y divide-white/[0.08]">
          {props.showSlot ? (
            <div className="py-3 space-y-1.5">
              <label htmlFor={slotSelectId} className={`${LABEL_CLASS} block`}>
                Partition slot
              </label>
              <p id={slotDescId} className="text-sm text-white/75">
                Chooses which A/B slot receives required boot images.
              </p>
              <select
                id={slotSelectId}
                aria-describedby={slotDescId}
                value={props.slotOverride}
                disabled={props.disabled}
                className={SELECT_CLASS}
                onChange={(event) => handleSlotChange(event.target.value)}
              >
                {SLOT_OPTIONS.map(([value, label]) => (
                  <option
                    key={value}
                    value={value}
                    className="bg-[var(--color-axion-bg)] text-white"
                  >
                    {label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {props.showWipe ? (
            <FlasherToggleSwitch
              id={wipeToggleId}
              disabled={props.disabled}
              label="Wipe super partition"
              desc={props.wipeDesc}
              checked={props.wipeSuper}
              onChange={props.onWipeSuperChange}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function CleanInstallOptions(props: CleanInstallOptionsProps) {
  const idPrefix = useId();
  const { release, profile, cdnImages, localPackages, effectiveTopology: topology, disabled } =
    props;
  const fastboot = profile.supportsFastboot && topology !== "samsung-recovery-only";
  const isDynamic = isDynamicTopology(topology, profile);
  const isAb = isAbTopology(topology);
  const hasBootstrap = fastboot && profile.bootstrapPartitions.length > 0;
  const showSlot = hasBootstrap && isAb;
  const showWipe = fastboot && profile.supportsWipeSuper && isDynamic;
  const hasFullFw = Boolean(
    release.firmware_url?.trim() &&
    !release.firmware_is_delta &&
    !release.firmware_pre_incremental?.trim(),
  );
  const hasActive = (showWipe && props.wipeSuper) || (showSlot && props.slotOverride !== "auto");
  const [advancedOpen, toggleAdvanced] = useAdvancedDisclosure(hasActive);
  const wipeDesc = profile.wipeSuperRecommendedFromStock
    ? "Resets the super partition layout. Recommended when coming from stock OS."
    : "Resets the super partition layout before recovery sideload.";
  return (
    <div className={`space-y-4 pt-4 ${BORDER_TOP_CLASS}`}>
      <div>
        <h3 className={`${HEADING_CLASS} mb-2`}>Required boot images</h3>
        {hasBootstrap ? (
          <div className={LIST_BOX_CLASS}>
            {profile.bootstrapPartitions.map((spec, index) => {
              const matches = findBootstrapMatches(spec, cdnImages, localPackages);
              const slotPolicy = resolveEffectiveSlotPolicy(
                spec.slotPolicy,
                props.slotOverride,
                isAb,
              );
              return (
                <BootstrapRow
                  key={`${spec.partition}-${spec.filename}-${spec.slotPolicy}-${index}`}
                  spec={spec}
                  slotPolicy={slotPolicy}
                  local={matches.local}
                  cdn={matches.cdn}
                />
              );
            })}
          </div>
        ) : (
          <p className={`text-sm text-white/75 ${CARD_CLASS} px-4 py-3`}>
            This phone installs from recovery over ADB Sideload and does not need separate boot
            images.
          </p>
        )}
      </div>
      {hasFullFw || showWipe || showSlot ? (
        <div className={`divide-y divide-white/[0.08] ${BORDER_TOP_CLASS}`}>
          {hasFullFw ? (
            <FlasherToggleSwitch
              id={`${idPrefix}-clean-include-firmware`}
              label="Include firmware"
              desc={formatFirmwareOtaDescription(release)}
              disabled={disabled}
              checked={props.includeFirmwareOta}
              onChange={props.onIncludeFirmwareOtaChange}
            />
          ) : null}
          {showWipe || showSlot ? (
            <AdvancedSection
              idPrefix={idPrefix}
              showSlot={showSlot}
              showWipe={showWipe}
              wipeDesc={wipeDesc}
              slotOverride={props.slotOverride}
              onSlotOverrideChange={props.onSlotOverrideChange}
              wipeSuper={props.wipeSuper}
              onWipeSuperChange={props.onWipeSuperChange}
              disabled={disabled}
              open={advancedOpen}
              onToggle={toggleAdvanced}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
