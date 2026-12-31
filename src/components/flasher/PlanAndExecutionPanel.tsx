// SPDX-License-Identifier: Apache-2.0
"use client";

import {
  CheckCircle2, Circle, Loader2, PauseCircle, Play, Power, SkipForward, Square, XCircle,
} from "lucide-react";
import {
  M3E_PILL_DESTRUCTIVE_CLASS, M3E_PILL_PRIMARY_CLASS,
} from "@/components/flasher/m3eButtonGroup";
import {
  DeltaFallbackBanner, PreFlightIssueRow, TransferProgressBlock, WaitingCheckpointBanner,
  type DeltaFallbackBannerProps, type WaitingCheckpointBannerProps,
} from "@/components/flasher/PlanExecutionDetails";
import {
  CliCommandsDrawer, OperationLogConsole,
} from "@/components/flasher/PlanExecutionDrawers";
import type { QuickRebootTarget } from "@/components/flasher/flasherFallbackActions";
import {
  isStepRebootSupported, resolveStepRebootTarget, STEP_REBOOT_LABELS,
} from "@/components/flasher/stepRebootHelpers";
import { formatBytes } from "@/lib/flasher/formatBytes";
import type {
  DeviceFlashProfile, FlashPlan, FlashStep, LiveDeviceInfo, LogEntry,
  PreFlightRecoveryAction, SlotFlashPolicy, StepRuntimeStatus, TransferProgress,
} from "@/lib/flasher/types";

export { isStepRebootSupported, resolveStepRebootTarget };

export interface PlanAndExecutionPanelProps {
  plan: FlashPlan | null;
  stepStatuses: Record<string, StepRuntimeStatus>;
  stepErrors: Record<string, string>;
  isRunning: boolean;
  isConnecting?: boolean;
  liveDevice?: LiveDeviceInfo | null;
  profile?: DeviceFlashProfile | null;
  waitingPrompt: WaitingCheckpointBannerProps["waitingPrompt"] | null;
  progress: TransferProgress | null;
  logs: LogEntry[];
  webUsbSupported: boolean;
  hasConnectedDevice: boolean;
  deltaFallbackOffer: DeltaFallbackBannerProps["offer"] | null;
  onStartFlash: () => void;
  onCancelFlash: () => void;
  onContinueCheckpoint: () => void;
  onConnectUsb: () => void;
  onRequestReboot?: (target: QuickRebootTarget) => void;
  onApplyRecoveryAction: (action: PreFlightRecoveryAction) => void;
  onAcceptDeltaFallback: () => void;
  onClearLogs: () => void;
}

type ActivePlanProps = PlanAndExecutionPanelProps & { plan: FlashPlan };

interface ExecutionStepRowProps {
  step: FlashStep;
  index: number;
  status: StepRuntimeStatus;
  errorMessage: string | null;
  rebootTarget: QuickRebootTarget | null;
  rebootDisabled: boolean;
  onRequestReboot?: (target: QuickRebootTarget) => void;
}

const BODY_TEXT_CLASS = "text-sm leading-relaxed text-white/75 wrap-anywhere max-w-[52ch]";
const STEP_ERROR_CLASS =
  "sm:ml-11 rounded-lg bg-red-500/12 px-3 py-2 text-sm leading-relaxed text-red-200 " +
  "wrap-anywhere max-w-[52ch]";
const PARTITION_BADGE_CLASS =
  "rounded-md bg-white/[0.08] px-2 py-0.5 font-mono text-xs text-white/85";
const SLOT_BADGE_CLASS = "rounded-md bg-white/[0.06] px-2 py-0.5 text-xs text-white/75";
const STEP_REBOOT_BTN_CLASS =
  "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full bg-white/[0.08] px-3.5 py-2 " +
  "text-xs font-medium text-white whitespace-nowrap transition-colors " +
  "motion-reduce:transition-none enabled:hover:bg-white/15 cursor-pointer " +
  "disabled:text-white/55 disabled:cursor-not-allowed focus-visible:outline-2 " +
  "focus-visible:outline-offset-2 focus-visible:outline-[var(--color-flasher-primary)]";
const ACCENT_TONE = "text-[var(--color-flasher-primary)]";
const RUNNING_STATUS_MESSAGE =
  "Flashing in progress. Keep your phone connected until finished.";
const EMPTY_STEPS_MESSAGE = "No steps are available for this build.";
const UNSUPPORTED_BROWSER_STEPS_MESSAGE =
  "WebUSB is not available in this browser. " +
  "Open this page in a supported browser to load install steps.";

const SLOT_POLICY_TAGS: Readonly<Record<SlotFlashPolicy, string | null>> = {
  active: "active slot",
  all: "slots a + b",
  a: "slot a",
  b: "slot b",
  "ab-suffix": "a/b slot",
  none: null,
};

type StepStatusMeta = readonly [string | null, string, typeof Circle, string];

const STEP_STATUS_META: Record<StepRuntimeStatus, StepStatusMeta> = {
  pending: [null, "text-white/70", Circle, "text-white/50"],
  running: [
    "Running",
    ACCENT_TONE,
    Loader2,
    `${ACCENT_TONE} animate-spin motion-reduce:animate-none`,
  ],
  "waiting-user": ["Action needed", "text-amber-300", PauseCircle, "text-amber-300"],
  done: ["Done", "text-emerald-300", CheckCircle2, "text-emerald-400"],
  skipped: ["Skipped", "text-white/70", SkipForward, "text-white/60"],
  failed: ["Failed", "text-red-300", XCircle, "text-red-400"],
};

function getStepStatus(
  stepStatuses: Record<string, StepRuntimeStatus>,
  stepId: string
): StepRuntimeStatus {
  if (!Object.hasOwn(stepStatuses, stepId)) {
    return "pending";
  }
  const status = stepStatuses[stepId];
  return Object.hasOwn(STEP_STATUS_META, status) ? status : "pending";
}

function getStepError(stepErrors: Record<string, string>, stepId: string): string | null {
  if (!Object.hasOwn(stepErrors, stepId)) {
    return null;
  }
  const message = stepErrors[stepId].trim();
  return message.length > 0 ? message : null;
}

function formatArtifactSize(size?: number): string | null {
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
    return null;
  }
  return formatBytes(size);
}

function getStartDisabledReason(props: ActivePlanProps): string | null {
  if (!props.webUsbSupported) {
    return props.plan.cliCommands.length > 0
      ? "USB flashing requires Chrome, Edge, or Brave. Use the manual commands below."
      : "USB flashing requires Chrome, Edge, or Brave.";
  }
  if (props.isConnecting) {
    return "Wait for the device check to finish before starting.";
  }
  if (props.waitingPrompt !== null) {
    return "Finish the current prompt before starting again.";
  }
  const blockerCount = props.plan.issues.filter((issue) => issue.severity === "blocker").length;
  if (blockerCount > 0) {
    return blockerCount === 1
      ? "Fix 1 issue above before starting."
      : `Fix ${blockerCount} issues above before starting.`;
  }
  if (!props.hasConnectedDevice) {
    return "Connect your phone over USB to start.";
  }
  if (props.plan.steps.length === 0) {
    return EMPTY_STEPS_MESSAGE;
  }
  return null;
}

function ExecutionStepHeader({ step }: { step: FlashStep }) {
  const partition = step.partition?.trim() || null;
  const slotTag =
    step.slotPolicy && Object.hasOwn(SLOT_POLICY_TAGS, step.slotPolicy)
      ? SLOT_POLICY_TAGS[step.slotPolicy]
      : null;
  const artifactSize = formatArtifactSize(step.artifactSize);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm font-medium text-white wrap-anywhere">{step.title}</span>
      {partition && <code className={PARTITION_BADGE_CLASS}>{partition}</code>}
      {slotTag && <span className={SLOT_BADGE_CLASS}>{slotTag}</span>}
      {artifactSize && <span className="text-xs tabular-nums text-white/70">{artifactSize}</span>}
    </div>
  );
}

function ExecutionStepRow(props: ExecutionStepRowProps) {
  const [label, tone, StatusIcon, iconClass] = STEP_STATUS_META[props.status];
  const isActive = props.status === "running" || props.status === "waiting-user";
  const statusClass = `shrink-0 text-xs font-medium whitespace-nowrap ${tone}`;
  const { rebootTarget, onRequestReboot } = props;
  return (
    <li
      aria-current={isActive ? "step" : undefined}
      className="py-3.5 first:pt-0 last:pb-0 space-y-2"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <div className="mt-0.5 flex items-center gap-2 shrink-0">
            <span className="w-5 text-right font-mono text-xs tabular-nums text-white/65">
              {props.index + 1}.
            </span>
            <StatusIcon className={`h-4 w-4 shrink-0 ${iconClass}`} aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-1">
            <ExecutionStepHeader step={props.step} />
            <p className={BODY_TEXT_CLASS}>{props.step.detail}</p>
          </div>
        </div>
        {(rebootTarget && onRequestReboot || label !== null) && (
          <div className="flex items-center gap-2.5 shrink-0">
            {rebootTarget && onRequestReboot && (
              <button
                type="button"
                disabled={props.rebootDisabled}
                onClick={() => onRequestReboot(rebootTarget)}
                className={STEP_REBOOT_BTN_CLASS}
              >
                <Power className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {STEP_REBOOT_LABELS[rebootTarget]}
              </button>
            )}
            {label !== null && <span className={statusClass}>{label}</span>}
          </div>
        )}
      </div>
      {props.status === "failed" && props.errorMessage && (
        <p role="alert" className={STEP_ERROR_CLASS}>{props.errorMessage}</p>
      )}
    </li>
  );
}

function PrimaryActionBar(props: ActivePlanProps & { disabledReason: string | null }) {
  const hasWaitingPrompt = props.waitingPrompt !== null;
  const statusMessage = props.isRunning
    ? (hasWaitingPrompt ? null : RUNNING_STATUS_MESSAGE)
    : props.disabledReason;
  return (
    <div className="border-t border-white/[0.08] pt-5 space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {props.isRunning ? (
          <button
            type="button"
            onClick={props.onCancelFlash}
            className={M3E_PILL_DESTRUCTIVE_CLASS}
          >
            <Square className="h-4 w-4" aria-hidden="true" />
            Stop flashing
          </button>
        ) : (
          <button
            type="button"
            disabled={props.disabledReason !== null}
            onClick={props.onStartFlash}
            className={M3E_PILL_PRIMARY_CLASS}
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            Start flashing
          </button>
        )}
      </div>
      {statusMessage && (
        <p role="status" aria-live="polite" className={BODY_TEXT_CLASS}>{statusMessage}</p>
      )}
    </div>
  );
}

function PreFlightIssuesList(props: ActivePlanProps & { busy: boolean }) {
  if (props.plan.issues.length === 0) {
    return null;
  }
  return (
    <ul
      aria-label="Install notices"
      className="divide-y divide-white/[0.08] overflow-hidden rounded-xl bg-white/[0.03]"
    >
      {props.plan.issues.map((issue) => (
        <PreFlightIssueRow
          key={issue.id}
          issue={issue}
          isRunning={props.busy}
          hasConnectedDevice={props.hasConnectedDevice}
          onApplyRecoveryAction={props.onApplyRecoveryAction}
        />
      ))}
    </ul>
  );
}

function ExecutionStepsSection(props: ActivePlanProps & { busy: boolean }) {
  const liveDevice = props.hasConnectedDevice ? (props.liveDevice ?? null) : null;
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-white">Steps</h3>
      {props.plan.steps.length > 0 ? (
        <ol className="divide-y divide-white/[0.08]">
          {props.plan.steps.map((step, index) => (
            <ExecutionStepRow
              key={step.id}
              step={step}
              index={index}
              status={getStepStatus(props.stepStatuses, step.id)}
              errorMessage={getStepError(props.stepErrors, step.id)}
              rebootTarget={resolveStepRebootTarget(step, liveDevice, props.profile ?? null)}
              rebootDisabled={props.busy}
              onRequestReboot={props.onRequestReboot}
            />
          ))}
        </ol>
      ) : (
        <p className={BODY_TEXT_CLASS}>{EMPTY_STEPS_MESSAGE}</p>
      )}
    </div>
  );
}

function ActivePlanBody(props: ActivePlanProps) {
  const busy = props.isRunning || Boolean(props.isConnecting);
  const disabledReason = getStartDisabledReason(props);
  return (
    <>
      <PreFlightIssuesList {...props} busy={busy} />
      {props.waitingPrompt && (
        <WaitingCheckpointBanner
          waitingPrompt={props.waitingPrompt}
          webUsbSupported={props.webUsbSupported}
          onContinueCheckpoint={props.onContinueCheckpoint}
          onConnectUsb={props.onConnectUsb}
        />
      )}
      {props.deltaFallbackOffer && (
        <DeltaFallbackBanner
          offer={props.deltaFallbackOffer}
          isRunning={busy}
          hasConnectedDevice={props.hasConnectedDevice}
          onAcceptDeltaFallback={props.onAcceptDeltaFallback}
        />
      )}
      {props.progress && <TransferProgressBlock progress={props.progress} />}
      <ExecutionStepsSection {...props} busy={busy} />
      <PrimaryActionBar {...props} disabledReason={disabledReason} />
      <CliCommandsDrawer commands={props.plan.cliCommands} />
    </>
  );
}

export function PlanAndExecutionPanel(props: PlanAndExecutionPanelProps) {
  const completedCount = props.plan
    ? props.plan.steps.filter((step) => getStepStatus(props.stepStatuses, step.id) === "done")
        .length
    : 0;
  return (
    <section className="rounded-2xl border border-white/10 bg-[var(--color-flasher-card)] p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-white">Install</h2>
        {props.plan && (props.isRunning || completedCount > 0) && (
          <span className="text-sm tabular-nums text-white/75">
            {completedCount} of {props.plan.steps.length} steps complete
          </span>
        )}
      </div>
      {props.plan ? (
        <ActivePlanBody {...props} plan={props.plan} />
      ) : (
        <p className={BODY_TEXT_CLASS}>
          {props.hasConnectedDevice
            ? "Choose a build above to see the install steps."
            : props.webUsbSupported
              ? "Connect your phone to load builds and install steps."
              : UNSUPPORTED_BROWSER_STEPS_MESSAGE}
        </p>
      )}
      <OperationLogConsole logs={props.logs} onClearLogs={props.onClearLogs} />
    </section>
  );
}

export default PlanAndExecutionPanel;
