// SPDX-License-Identifier: Apache-2.0
"use client";

import { twMerge } from "tailwind-merge";
import {
  M3E_PILL_PRIMARY_CLASS, M3E_PILL_TONAL_CLASS,
} from "@/components/flasher/m3eButtonGroup";
import { formatBytes } from "@/lib/flasher/formatBytes";
import type { OtaReleaseEntry } from "@/lib/flasher/types";

export interface FlasherToggleSwitchProps {
  id: string;
  label: string;
  desc?: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}

const MS_EPOCH_THRESHOLD = 1e12;
const MS_PER_SECOND = 1000;
const ZIP_EXTENSION_REGEX = /\.zip$/i;
const DATE_FMT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
};
const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";

export function formatKnownBytes(size: number | undefined): string | null {
  if (typeof size === "number" && Number.isFinite(size) && size > 0) {
    return formatBytes(size);
  }
  return null;
}

export function formatEpochDate(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) {
    return "Unknown date";
  }
  const date = new Date(sec > MS_EPOCH_THRESHOLD ? sec : sec * MS_PER_SECOND);
  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }
  return date.toLocaleDateString("en-US", DATE_FMT);
}

export function formatFirmwareOtaDescription(release: OtaReleaseEntry): string {
  const name = release.firmware_filename?.trim()
    || `${release.filename.replace(ZIP_EXTENSION_REGEX, "")}-firmware-ota.zip`;
  const size = formatKnownBytes(release.firmware_size);
  const parts = release.firmware_partitions?.length
    ? ` · Partitions: ${release.firmware_partitions.join(", ")}`
    : "";
  return `${name}${size ? ` (${size})` : ""}${parts}`;
}

export function buildVersionBtnClass(active: boolean): string {
  const base = active ? M3E_PILL_PRIMARY_CLASS : M3E_PILL_TONAL_CLASS;
  return twMerge(base, "min-h-[44px] sm:min-h-[36px] px-3.5 py-1.5 tabular-nums");
}

export function ReleaseMetaGrid(props: {
  pairs: ReadonlyArray<readonly [string, string]>;
  extraClass?: string;
}) {
  return (
    <dl className={`grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs ${props.extraClass ?? ""}`}>
      {props.pairs.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-white/65">{label}</dt>
          <dd className="font-mono text-white/90 wrap-anywhere mt-0.5 tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function FlasherToggleSwitch(props: FlasherToggleSwitchProps) {
  const descId = props.desc ? `${props.id}-desc` : undefined;
  let track =
    "bg-[var(--color-flasher-surface-hover)] ring-1 ring-inset " +
    "ring-[var(--color-flasher-disabled-text)]";
  if (props.disabled) {
    track = "bg-[var(--color-flasher-surface)]";
  } else if (props.checked) {
    track = "bg-[var(--color-flasher-primary)]";
  }
  const thumbPos = props.checked ? "translate-x-6" : "translate-x-1";
  let thumbTone = "bg-[var(--color-flasher-on-surface)]";
  if (props.disabled) {
    thumbTone = "bg-[var(--color-flasher-disabled-text)]";
  } else if (props.checked) {
    thumbTone = "bg-[var(--color-flasher-on-primary)]";
  }
  const labelTone = props.disabled
    ? "cursor-not-allowed text-white/60"
    : "cursor-pointer text-white";
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <label htmlFor={props.id} className={`text-sm font-medium block ${labelTone}`}>
          {props.label}
        </label>
        {props.desc ? (
          <p id={descId} className="text-sm text-white/75 mt-0.5 wrap-anywhere">
            {props.desc}
          </p>
        ) : null}
      </div>
      <button
        id={props.id}
        type="button"
        role="switch"
        aria-checked={props.checked}
        aria-describedby={descId}
        disabled={props.disabled}
        onClick={() => props.onChange(!props.checked)}
        className={
          "inline-flex min-h-12 min-w-12 shrink-0 items-center justify-end rounded-lg " +
          `cursor-pointer disabled:cursor-not-allowed ${FOCUS_RING_CLASS}`
        }
      >
        <span className={`relative inline-flex h-7 w-12 items-center rounded-full ${track}`}>
          <span
            className={
              "inline-block h-5 w-5 rounded-full transition-transform " +
              `motion-reduce:transition-none ${thumbPos} ${thumbTone}`
            }
          />
        </span>
      </button>
    </div>
  );
}
