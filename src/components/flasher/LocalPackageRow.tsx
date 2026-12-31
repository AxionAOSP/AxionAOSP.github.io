// SPDX-License-Identifier: Apache-2.0
"use client";

import { useId } from "react";
import { FileArchive, HardDrive, Trash2 } from "lucide-react";
import { formatBytes } from "@/lib/flasher/formatBytes";
import type {
  LocalPackageSelection,
  PackageArtifactType,
  ZipOtaMetadata,
} from "@/lib/flasher/types";

export interface LocalPackageRowProps {
  item: LocalPackageSelection;
  disabled: boolean;
  onPartitionChange: (filename: string, value: string) => void;
  onRemove: (filename: string) => void;
}

const ACCENT_TEXT_CLASS = "text-[var(--color-flasher-primary)]";
const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-[var(--color-flasher-primary)]";
const DISABLED_CONTROL_CLASS = "disabled:opacity-50 disabled:cursor-not-allowed";
const REMOVE_BUTTON_CLASS =
  "min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg " +
  "text-white/70 enabled:hover:text-red-300 enabled:hover:bg-red-500/10 shrink-0 " +
  `transition-colors cursor-pointer ${DISABLED_CONTROL_CLASS} focus-visible:outline-offset-2 ` +
  FOCUS_RING_CLASS;
const PARTITION_INPUT_CLASS =
  "sm:w-64 min-h-[44px] sm:min-h-[38px] rounded-lg bg-white/[0.04] border border-white/15 " +
  `px-3 py-1.5 font-mono text-sm text-white ${DISABLED_CONTROL_CLASS} ` +
  `focus-visible:-outline-offset-2 ${FOCUS_RING_CLASS}`;
const WRAP_NAME_CLASS = "wrap-anywhere";
const COMMAND_BLOCK_CLASS =
  "max-h-28 overflow-y-auto font-mono text-xs text-white/80 whitespace-pre-wrap " +
  `${WRAP_NAME_CLASS} bg-[var(--color-axion-bg)] rounded-md p-2`;
const META_ROW_CLASS =
  "flex flex-wrap items-center gap-2 mt-1 text-xs text-white/75 tabular-nums";
const OTA_LIST_CLASS =
  "mt-2.5 rounded-lg bg-white/[0.03] p-3 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs";
const PARTITION_ROW_CLASS =
  "mt-3 flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2";

export const PACKAGE_TYPE_LABELS: Readonly<Record<PackageArtifactType, string>> = {
  "full-ota": "Full OTA",
  "delta-ota": "Delta OTA",
  "dev-delta-ota": "Dev Delta OTA",
  "firmware-ota": "Firmware OTA",
  "fastboot-updatepackage": "Fastboot Package",
  "partition-image": "Partition Image",
  unknown: "Package",
};

function formatPackageSize(size: number): string {
  if (!Number.isFinite(size) || size <= 0) {
    return "Size unavailable";
  }
  return formatBytes(size);
}

function formatAndroidInfoRequirements(metadata: ZipOtaMetadata): string {
  const entries = Object.entries(metadata.androidInfoRequirements).filter(
    (entry) => entry[0].length > 0 && entry[1].length > 0,
  );
  return entries.map((entry) => `${entry[0]}=${entry[1].join("|")}`).join(" · ");
}

function renderFastbootMetadata(metadata: ZipOtaMetadata) {
  const requirementText = formatAndroidInfoRequirements(metadata);
  const images = metadata.imageEntries;
  const taskCount = metadata.fastbootInfoCommands.length;
  const heading = metadata.hasFastbootInfo
    ? "fastboot-info.txt"
    : requirementText.length > 0
      ? "android-info.txt"
      : "Fastboot archive";
  const summary = metadata.hasFastbootInfo
    ? `${taskCount} task${taskCount === 1 ? "" : "s"}`
    : `${images.length} image${images.length === 1 ? "" : "s"}`;

  return (
    <div className="mt-2.5 rounded-lg bg-white/[0.03] p-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 text-white/85 font-medium">
        <span>{heading}</span>
        <span className="tabular-nums text-white/70">{summary}</span>
      </div>
      {requirementText ? (
        <p className={`font-mono text-white/75 ${WRAP_NAME_CLASS}`}>{requirementText}</p>
      ) : null}
      {images.length > 0 ? (
        <p className={`font-mono text-white/75 ${WRAP_NAME_CLASS}`}>
          Images ({images.length}): {images.join(", ")}
        </p>
      ) : null}
      {metadata.hasFastbootInfo && taskCount > 0 ? (
        <pre data-lenis-prevent className={COMMAND_BLOCK_CLASS}>
          {metadata.fastbootInfoCommands.join("\n")}
        </pre>
      ) : null}
    </div>
  );
}

function renderOtaMetadata(metadata: ZipOtaMetadata) {
  const payloadStatus = metadata.hasPayloadBin ? "payload.bin present" : "no payload.bin";
  const preDevice = metadata.preDevice.length > 0 ? metadata.preDevice.join(", ") : "Any";
  const otaSummary = `${metadata.otaType ?? "Unknown"} · ${payloadStatus}`;
  const fields: ReadonlyArray<{
    label: string;
    value: string | null;
  }> = [
    { label: "Device", value: preDevice },
    { label: "Type", value: otaSummary },
    { label: "From build", value: metadata.preBuildIncremental },
    { label: "To build", value: metadata.postBuildIncremental },
  ];

  return (
    <dl className={OTA_LIST_CLASS}>
      {fields.map((field) => {
        if (!field.value) {
          return null;
        }
        return (
          <div key={field.label} className="min-w-0">
            <dt className="text-white/65">{field.label}</dt>
            <dd className={`font-mono text-white/90 ${WRAP_NAME_CLASS}`}>{field.value}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function renderPartitionEditor(props: LocalPackageRowProps, inputId: string) {
  const filename = props.item.file.name;

  return (
    <div className={PARTITION_ROW_CLASS}>
      <label htmlFor={inputId} className="text-xs font-medium text-white/75 shrink-0">
        Partition
      </label>
      <input
        id={inputId}
        type="text"
        value={props.item.partitionName ?? ""}
        disabled={props.disabled}
        placeholder="boot, vendor_boot, init_boot, recovery..."
        className={PARTITION_INPUT_CLASS}
        onChange={(event) => {
          if (!props.disabled) {
            props.onPartitionChange(filename, event.target.value);
          }
        }}
      />
    </div>
  );
}

function renderPackageHeader(props: LocalPackageRowProps) {
  const filename = props.item.file.name;
  const Icon = props.item.type === "partition-image" ? HardDrive : FileArchive;
  const sizeLabel = formatPackageSize(props.item.file.size);

  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-start gap-3 min-w-0 flex-1">
        <Icon aria-hidden="true" className={`w-4 h-4 shrink-0 mt-1 ${ACCENT_TEXT_CLASS}`} />
        <div className="min-w-0">
          <p className={`font-mono text-sm font-medium text-white ${WRAP_NAME_CLASS}`}>
            {filename}
          </p>
          <div className={META_ROW_CLASS}>
            <span className="rounded bg-white/[0.08] px-2 py-0.5 text-white/90">
              {PACKAGE_TYPE_LABELS[props.item.type]}
            </span>
            <span>{sizeLabel}</span>
          </div>
        </div>
      </div>
      <button
        type="button"
        disabled={props.disabled}
        aria-label={`Remove ${filename}`}
        className={REMOVE_BUTTON_CLASS}
        onClick={() => {
          if (!props.disabled) {
            props.onRemove(filename);
          }
        }}
      >
        <Trash2 aria-hidden="true" className="w-4 h-4" />
      </button>
    </div>
  );
}

export function LocalPackageRow(props: LocalPackageRowProps) {
  const partitionInputId = useId();
  const { item } = props;
  const showFastboot =
    item.type === "fastboot-updatepackage" || Boolean(item.metadata?.hasFastbootInfo);

  return (
    <div className="p-4">
      {renderPackageHeader(props)}
      {item.type === "partition-image" ? renderPartitionEditor(props, partitionInputId) : null}
      {item.metadata
        ? showFastboot
          ? renderFastbootMetadata(item.metadata)
          : renderOtaMetadata(item.metadata)
        : null}
    </div>
  );
}

export default LocalPackageRow;
