// SPDX-License-Identifier: Apache-2.0
"use client";

import { useMemo, useState } from "react";
import { Check, RefreshCw } from "lucide-react";
import { CustomOtaJsonLoader } from "@/components/flasher/CustomOtaJsonLoader";
import {
  M3E_GROUP_4_CLASS, m3eConnectedSegmentClass,
} from "@/components/flasher/m3eButtonGroup";
import { formatBytes } from "@/lib/flasher/formatBytes";
import type {
  CdnFileEntry, DeviceReleaseBundle, FlashMode, OfficialDeviceSummary, OtaReleaseEntry,
} from "@/lib/flasher/types";

export interface CdnSnapshotModeProps {
  selectedDevice: OfficialDeviceSummary | null;
  bundle: DeviceReleaseBundle | null;
  bundleLoading: boolean;
  selectedCdnFile: CdnFileEntry | null;
  onSelectCdnFile: (file: CdnFileEntry) => void;
  customReleaseOverride: OtaReleaseEntry | null;
  onCustomReleaseChange: (release: OtaReleaseEntry | null) => void;
  onSwitchToMode: (mode: FlashMode) => void;
  onRefreshBundle: () => void;
  disabled: boolean;
}

type CdnCategoryTab = "snapshots" | "delta-firmware" | "fastboot" | "images";

interface ArtifactListProps {
  selectedDevice: OfficialDeviceSummary | null;
  bundle: DeviceReleaseBundle | null;
  bundleLoading: boolean;
  selectedCdnFile: CdnFileEntry | null;
  onSelectCdnFile: (file: CdnFileEntry) => void;
  onRefreshBundle: () => void;
  disabled: boolean;
  activeItems: CdnFileEntry[];
}

const CATEGORY_TABS: ReadonlyArray<readonly [CdnCategoryTab, string]> = [
  ["snapshots", "Full builds"],
  ["delta-firmware", "Updates"],
  ["fastboot", "Fastboot"],
  ["images", "Images"],
];

const DARK_LIST_CLASS = "rounded-xl bg-[var(--color-axion-bg)] divide-y divide-white/[0.07]";
const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const FOCUS_INSET_CLASS =
  "focus-visible:outline-2 focus-visible:-outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const RETRY_BUTTON_CLASS =
  "min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 rounded-lg px-3 py-2 " +
  "text-sm bg-white/[0.07] enabled:hover:bg-white/[0.12] text-white shrink-0 cursor-pointer " +
  "transition-colors motion-reduce:transition-none disabled:opacity-50 " +
  `disabled:cursor-not-allowed ${FOCUS_RING_CLASS}`;
const BADGE_CLASS = "rounded-md bg-white/[0.08] px-1.5 py-0.5 text-[11px] text-white/80";

function formatChecksumLabel(checksum: string): string {
  if (/^[0-9a-f]{64}$/i.test(checksum)) {
    return "SHA-256";
  }
  if (/^[0-9a-f]{32}$/i.test(checksum)) {
    return "MD5";
  }
  return "Checksum";
}

function CdnArtifactRow(props: {
  file: CdnFileEntry;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const { file, selected, disabled, onSelect } = props;
  const checksum = file.checksum.trim();
  const toneClass = selected
    ? "bg-[var(--color-flasher-primary)]/14"
    : "enabled:hover:bg-white/[0.04]";
  const rowClass =
    "w-full text-left px-4 py-3 min-h-[44px] flex items-start justify-between gap-3 " +
    "cursor-pointer transition-colors motion-reduce:transition-none disabled:opacity-50 " +
    `disabled:cursor-not-allowed ${FOCUS_INSET_CLASS} ${toneClass}`;
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onSelect}
      className={rowClass}
    >
      <div className="min-w-0 space-y-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-mono text-xs sm:text-sm font-medium text-white min-w-0 wrap-anywhere">
            {file.name}
          </span>
          {file.flavor ? <span className={BADGE_CLASS}>{file.flavor}</span> : null}
          {file.version ? <span className={BADGE_CLASS}>v{file.version}</span> : null}
        </div>
        <div className="flex items-center gap-3 flex-wrap text-xs text-white/70 tabular-nums">
          <span>{formatBytes(file.size)}</span>
          {file.date ? <span>{file.date}</span> : null}
          {checksum ? (
            <span className="font-mono min-w-0 wrap-anywhere">
              {formatChecksumLabel(checksum)}: {checksum}
            </span>
          ) : null}
        </div>
      </div>
      {selected ? (
        <Check
          aria-hidden="true"
          className="w-4 h-4 text-[var(--color-flasher-primary)] shrink-0 mt-1"
        />
      ) : null}
    </button>
  );
}

function CdnArtifactContent(props: ArtifactListProps) {
  if (props.bundleLoading) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading files..."
        className={`${DARK_LIST_CLASS} animate-pulse motion-reduce:animate-none`}
      >
        {[0, 1, 2].map((index) => (
          <div key={index} className="px-4 py-3 space-y-2">
            <div className="h-4 w-64 max-w-[75%] rounded bg-white/[0.08]" />
            <div className="h-3 w-40 rounded bg-white/[0.05]" />
          </div>
        ))}
      </div>
    );
  }
  const alertMessage = props.bundle
    ? props.bundle.cdnError?.trim()
    : "Could not load files for this device.";
  if (alertMessage) {
    return (
      <div
        role="alert"
        className={
          "rounded-xl bg-red-500/[0.10] p-4 flex flex-col sm:flex-row " +
          "sm:items-center justify-between gap-3"
        }
      >
        <p className="text-sm text-red-100 wrap-anywhere">{alertMessage}</p>
        <button
          type="button"
          disabled={props.disabled}
          onClick={props.onRefreshBundle}
          className={RETRY_BUTTON_CLASS}
        >
          <RefreshCw aria-hidden="true" className="w-3.5 h-3.5" />
          <span>Try again</span>
        </button>
      </div>
    );
  }
  if (props.activeItems.length === 0) {
    return (
      <p className="text-sm text-white/75 py-6 text-center rounded-xl bg-[var(--color-axion-bg)]">
        No files in this category for {props.selectedDevice?.codename}.
      </p>
    );
  }
  return (
    <div data-lenis-prevent className={`max-h-80 overflow-y-auto ${DARK_LIST_CLASS}`}>
      {props.activeItems.map((file) => (
        <CdnArtifactRow
          key={file.absoluteUrl || file.name}
          file={file}
          disabled={props.disabled}
          onSelect={() => props.onSelectCdnFile(file)}
          selected={
            props.selectedCdnFile?.name === file.name &&
            props.selectedCdnFile?.absoluteUrl === file.absoluteUrl
          }
        />
      ))}
    </div>
  );
}

export default function CdnSnapshotMode(props: CdnSnapshotModeProps) {
  const [category, setCategory] = useState<CdnCategoryTab>("snapshots");
  const bundle = props.bundle;
  const grouped = useMemo<Record<CdnCategoryTab, CdnFileEntry[]>>(() => ({
    snapshots: bundle?.cdnSnapshots ?? [],
    "delta-firmware": [...(bundle?.cdnDeltaPackages ?? []), ...(bundle?.cdnFirmwarePackages ?? [])],
    fastboot: bundle?.cdnFastbootPackages ?? [],
    images: (bundle?.cdnFiles ?? []).filter((file) => file.type === "partition-image"),
  }), [bundle]);
  const tabs: ReadonlyArray<readonly [CdnCategoryTab, string]> = CATEGORY_TABS.map(([id, name]) => [
    id,
    props.bundleLoading || !bundle ? name : `${name} (${grouped[id].length})`,
  ]);
  return (
    <div className="space-y-4">
      {!props.selectedDevice ? (
        <p className="text-sm text-white/75 rounded-xl bg-white/[0.03] p-4">
          No official snapshot files are available for this phone.
        </p>
      ) : (
        <>
          <div role="group" aria-label="File categories" className={M3E_GROUP_4_CLASS}>
            {tabs.map(([id, label], index) => (
              <button
                key={id}
                type="button"
                aria-pressed={category === id}
                disabled={props.disabled}
                onClick={() => setCategory(id)}
                className={m3eConnectedSegmentClass({
                  index,
                  count: tabs.length,
                  selected: category === id,
                  responsiveGrid: "2x2-to-4",
                })}
              >
                {label}
              </button>
            ))}
          </div>
          <CdnArtifactContent {...props} activeItems={grouped[category]} />
        </>
      )}
      <CustomOtaJsonLoader
        selectedDeviceCodename={props.selectedDevice?.codename ?? null}
        customReleaseOverride={props.customReleaseOverride}
        onCustomReleaseChange={props.onCustomReleaseChange}
        onSwitchToMode={props.onSwitchToMode}
        disabled={props.disabled}
      />
    </div>
  );
}
