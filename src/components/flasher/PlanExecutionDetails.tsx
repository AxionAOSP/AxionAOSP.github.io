// SPDX-License-Identifier: Apache-2.0
"use client";

import { AlertOctagon, AlertTriangle, Info, PauseCircle, Usb } from "lucide-react";
import { M3E_PILL_PRIMARY_CLASS, M3E_PILL_TONAL_CLASS } from "@/components/flasher/m3eButtonGroup";
import { formatBytes } from "@/lib/flasher/formatBytes";
import type {
  FlashStep, PreFlightIssue, PreFlightRecoveryAction, TransferProgress,
} from "@/lib/flasher/types";

const BYTES_PER_MIB = 1024 * 1024;
const MAX_PCT = 100;
const RECOVERY_BTN =
  "w-full sm:w-auto min-h-11 shrink-0 inline-flex items-center justify-center rounded-full " +
  "bg-white/[0.1] px-4 py-2 text-xs font-semibold text-white enabled:hover:bg-white/[0.18] " +
  "disabled:bg-white/[0.06] disabled:text-white/55 disabled:cursor-not-allowed " +
  "transition-colors motion-reduce:transition-none whitespace-nowrap cursor-pointer " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const BODY_CLS = "text-sm leading-relaxed text-white/80 wrap-anywhere max-w-[52ch]";
const CHECKPOINT_BODY_CLS = "text-sm leading-relaxed text-white/85 wrap-anywhere max-w-[52ch]";
const ACCENT_ICON = "shrink-0 text-[var(--color-flasher-primary)]";
const ROW_BETWEEN = "flex flex-wrap items-center justify-between gap-2";
const ISSUE_ROW_CLS = "p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3";
const RECOVERY_LABELS: Readonly<Record<PreFlightRecoveryAction, string>> = {
  "cancel-snapshot": "Cancel pending update",
  "fallback-full-ota": "Use full update",
  "reboot-bootloader": "Reboot to bootloader",
  "reboot-recovery": "Reboot to recovery",
  "reboot-sideload": "Reboot to sideload",
};
type IssueMeta = readonly [string, typeof Info, string, string];
const ISSUE_META: Readonly<Record<PreFlightIssue["severity"], IssueMeta>> = {
  blocker: ["bg-red-500/10", AlertOctagon, "text-red-300", "Required"],
  warning: ["bg-amber-500/10", AlertTriangle, "text-amber-300", "Warning"],
  info: ["", Info, "text-white/80", "Info"],
};
interface PreFlightIssueRowProps {
  issue: PreFlightIssue;
  isRunning: boolean;
  hasConnectedDevice: boolean;
  onApplyRecoveryAction: (action: PreFlightRecoveryAction) => void;
}
export interface WaitingCheckpointBannerProps {
  waitingPrompt: {
    step: FlashStep;
    prompt: string;
  };
  webUsbSupported: boolean;
  onContinueCheckpoint: () => void;
  onConnectUsb: () => void;
}
export interface DeltaFallbackBannerProps {
  offer: {
    step: FlashStep;
    reason: string;
  };
  isRunning: boolean;
  hasConnectedDevice: boolean;
  onAcceptDeltaFallback: () => void;
}
export function PreFlightIssueRow(p: PreFlightIssueRowProps) {
  const [rowTone, Icon, iconTone, severityLabel] = ISSUE_META[p.issue.severity];
  const action = p.issue.recoveryAction;
  return (
    <li className={`${ISSUE_ROW_CLS} ${rowTone}`}>
      <div
        role={p.issue.severity === "blocker" ? "alert" : undefined}
        className="flex items-start gap-3 min-w-0"
      >
        <Icon
          role="img"
          aria-label={severityLabel}
          className={`h-4 w-4 shrink-0 mt-0.5 ${iconTone}`}
        />
        <div className="min-w-0 space-y-1">
          <span className="block text-sm font-medium text-white wrap-anywhere">
            {p.issue.title}
          </span>
          <p className={BODY_CLS}>{p.issue.detail}</p>
        </div>
      </div>
      {action && (
        <button
          type="button"
          disabled={p.isRunning || !p.hasConnectedDevice}
          className={RECOVERY_BTN}
          onClick={() => p.onApplyRecoveryAction(action)}
        >
          {RECOVERY_LABELS[action]}
        </button>
      )}
    </li>
  );
}
export function WaitingCheckpointBanner(p: WaitingCheckpointBannerProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-xl bg-[var(--color-flasher-primary)]/12 p-5 space-y-4"
    >
      <div className="flex items-start gap-3">
        <PauseCircle aria-hidden="true" className={`h-5 w-5 mt-0.5 ${ACCENT_ICON}`} />
        <div className="space-y-1 min-w-0">
          <h3 className="text-sm font-semibold text-white">{p.waitingPrompt.step.title}</h3>
          <p className={CHECKPOINT_BODY_CLS}>{p.waitingPrompt.prompt}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        <button type="button" onClick={p.onContinueCheckpoint} className={M3E_PILL_PRIMARY_CLASS}>
          Continue
        </button>
        {p.webUsbSupported && (
          <button type="button" onClick={p.onConnectUsb} className={M3E_PILL_TONAL_CLASS}>
            <Usb className="h-4 w-4" aria-hidden="true" />
            Check device
          </button>
        )}
      </div>
    </div>
  );
}
export function DeltaFallbackBanner(p: DeltaFallbackBannerProps) {
  const wrap = "rounded-xl bg-amber-500/12 p-4 flex flex-col sm:flex-row sm:items-center";
  const btn = `${M3E_PILL_PRIMARY_CLASS} shrink-0`;
  return (
    <div role="alert" className={`${wrap} justify-between gap-4`}>
      <div className="flex items-start gap-3 min-w-0">
        <AlertTriangle className="h-5 w-5 shrink-0 text-amber-300 mt-0.5" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-semibold text-white">
            Delta update failed: {p.offer.step.title}
          </h3>
          <p className={BODY_CLS}>{p.offer.reason}</p>
        </div>
      </div>
      <button
        type="button"
        disabled={p.isRunning || !p.hasConnectedDevice}
        className={btn}
        onClick={p.onAcceptDeltaFallback}
      >
        Use full update
      </button>
    </div>
  );
}
export function TransferProgressBlock({ progress: p }: { progress: TransferProgress }) {
  const pct = Math.min(MAX_PCT, Math.max(0, Number.isFinite(p.percent) ? p.percent : 0));
  const rounded = Math.round(pct);
  const xm = p.xferMultiplier;
  const xfer = typeof xm === "number" && Number.isFinite(xm) && xm >= 0
    ? `${xm.toFixed(2)}x`
    : null;
  const speed = Number.isFinite(p.bytesPerSecond) && p.bytesPerSecond > 0
    ? `${(p.bytesPerSecond / BYTES_PER_MIB).toFixed(1)} MB/s`
    : "0.0 MB/s";
  const done = formatBytes(p.transferredBytes);
  const summary = Number.isFinite(p.totalBytes) && p.totalBytes > 0
    ? `${done} / ${formatBytes(p.totalBytes)}`
    : done;
  return (
    <div className="rounded-xl bg-white/[0.04] p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-white truncate">{p.phase}</span>
        <span className={`text-sm font-semibold tabular-nums ${ACCENT_ICON}`}>{rounded}%</span>
      </div>
      <div
        role="progressbar"
        aria-label={p.phase.trim() || "Transfer progress"}
        aria-valuemin={0}
        aria-valuemax={MAX_PCT}
        aria-valuenow={rounded}
        className="relative h-2.5 w-full overflow-hidden rounded-full bg-white/10"
      >
        <div
          className="h-full rounded-full bg-[var(--color-flasher-primary)] transition-[width] duration-150 motion-reduce:transition-none"
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className={`${ROW_BETWEEN} text-xs text-white/75 tabular-nums`}>
        <span>{summary}</span>
        <div className="flex items-center gap-3">
          {xfer !== null && <span>Transfer: {xfer}</span>}
          <span>{speed}</span>
        </div>
      </div>
      {xfer !== null && (
        <p className="text-xs leading-relaxed text-white/75 max-w-[52ch]">
          Sideload finishes near 47% while the phone verifies the package.
        </p>
      )}
    </div>
  );
}
