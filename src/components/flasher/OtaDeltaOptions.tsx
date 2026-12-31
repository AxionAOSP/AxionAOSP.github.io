// SPDX-License-Identifier: Apache-2.0
"use client";

import { useId } from "react";
import { AlertTriangle } from "lucide-react";
import {
  FlasherToggleSwitch, formatFirmwareOtaDescription, formatKnownBytes, ReleaseMetaGrid,
} from "@/components/flasher/OfficialReleaseControls";
import type {
  LiveDeviceInfo, OtaMatchEvaluation, OtaReleaseEntry,
} from "@/lib/flasher/types";

export interface OtaDeltaOptionsProps {
  selectedCodename: string;
  liveDevice: LiveDeviceInfo | null;
  matchedLive: LiveDeviceInfo | null;
  release: OtaReleaseEntry;
  evaluation: OtaMatchEvaluation;
  preferDelta: boolean;
  includeFirmwareOta: boolean;
  disabled: boolean;
  onPreferDeltaChange: (value: boolean) => void;
  onIncludeFirmwareOtaChange: (value: boolean) => void;
}

const CARD_CLASS = "rounded-xl bg-white/[0.03]";
const BORDER_TOP_CLASS = "border-t border-[var(--color-axion-border)]";
const HEADING_CLASS = "text-base font-semibold text-white";
const WRAP_ROW_CLASS = "flex flex-wrap items-center";
const PILL_BASE = "rounded-full px-2.5 py-0.5 text-xs font-medium";
const OK_PILL = `${PILL_BASE} bg-emerald-500/15 text-emerald-300`;
const WARN_PILL = `${PILL_BASE} bg-amber-500/15 text-amber-200`;

function buildOtaWarnings(props: OtaDeltaOptionsProps): Array<readonly [string, string]> {
  const { liveDevice, matchedLive, release, evaluation } = props;
  const warnings: Array<readonly [string, string]> = [];
  if (liveDevice && !matchedLive) {
    const reported = liveDevice.codename.trim() || liveDevice.product.trim() || "unknown";
    warnings.push([
      "mismatch",
      `Connected phone (${reported}) does not match ${props.selectedCodename}.`,
    ]);
  }
  if (evaluation.isFlavorMismatch) {
    warnings.push([
      "flavor",
      `Connected phone runs ${matchedLive?.installedFlavor ?? "a different"} variant. ` +
      "Switching between GMS and Vanilla requires a clean install.",
    ]);
  }
  if (evaluation.isMajorUpgrade) {
    const installedVersion = matchedLive?.installedVersion?.trim();
    const versionDetail = installedVersion
      ? `Major version update (${installedVersion} to ${release.version}).`
      : `Major version update to ${release.version}.`;
    warnings.push(["major", `${versionDetail} Back up your data first.`]);
  }
  if (evaluation.isNewerThanInstalled === false) {
    warnings.push([
      "downgrade",
      "Selected build is not newer than what is installed. Downgrading may require a clean install.",
    ]);
  }
  return warnings;
}

export function OtaDeltaOptions(props: OtaDeltaOptionsProps) {
  const idPrefix = useId();
  const { liveDevice, matchedLive, release, evaluation } = props;
  const warnings = buildOtaWarnings(props);
  const eligible = evaluation.eligibleForDelta;
  const savings = formatKnownBytes(evaluation.deltaSavingsBytes);
  const fullSize = formatKnownBytes(release.size);
  const installedIncremental = matchedLive?.installedIncremental?.trim();
  const installed = installedIncremental
    || (matchedLive
      ? "Could not be read"
      : liveDevice
        ? "Connected phone does not match"
        : "Connect in ADB mode to check");
  return (
    <div className={`space-y-3 pt-4 ${BORDER_TOP_CLASS}`}>
      {warnings.map(([key, message]) => (
        <div
          key={key}
          role="status"
          className="rounded-xl bg-amber-500/[0.10] px-4 py-3 flex items-start gap-2.5"
        >
          <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
          <p className="text-sm text-amber-100 leading-relaxed">{message}</p>
        </div>
      ))}
      {evaluation.deltaAvailable ? (
        <div className={`${CARD_CLASS} px-4 py-3 space-y-2.5`}>
          <div className={`${WRAP_ROW_CLASS} justify-between gap-2`}>
            <h3 className={HEADING_CLASS}>Incremental update</h3>
            <div className={`${WRAP_ROW_CLASS} gap-1.5`}>
              <span className={eligible ? OK_PILL : WARN_PILL}>
                {eligible ? "Available" : "Using full update"}
              </span>
              {eligible && savings ? (
                <span className={`${OK_PILL} tabular-nums`}>Saves {savings}</span>
              ) : null}
            </div>
          </div>
          <p className="text-sm text-white/80 leading-relaxed">{evaluation.deltaReason}</p>
          <ReleaseMetaGrid
            pairs={[
              ["Required build", release.pre_incremental?.trim() || "Unspecified"],
              ["Installed build", installed],
            ]}
            extraClass="pt-1"
          />
          <div className={`${BORDER_TOP_CLASS} pt-1`}>
            <FlasherToggleSwitch
              id={`${idPrefix}-prefer-delta-toggle`}
              label="Use smaller delta update"
              desc="Downloads only the changed bytes. You can switch to the full update if needed."
              checked={props.preferDelta && eligible}
              disabled={props.disabled || !eligible}
              onChange={props.onPreferDeltaChange}
            />
          </div>
        </div>
      ) : (
        <p className={`text-sm text-white/75 ${CARD_CLASS} px-4 py-3`}>
          No delta update is available for this build.{" "}
          {fullSize ? `The full update (${fullSize})` : "The full update"} will be installed
          instead.
        </p>
      )}
      {evaluation.hasFirmwareOta ? (
        <div className={`${CARD_CLASS} px-4 py-1`}>
          <FlasherToggleSwitch
            id={`${idPrefix}-include-firmware-toggle`}
            label="Include firmware"
            desc={formatFirmwareOtaDescription(release)}
            checked={props.includeFirmwareOta}
            disabled={props.disabled}
            onChange={props.onIncludeFirmwareOtaChange}
          />
        </div>
      ) : null}
    </div>
  );
}
