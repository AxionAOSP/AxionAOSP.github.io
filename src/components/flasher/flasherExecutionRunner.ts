// SPDX-License-Identifier: Apache-2.0
import { isAbortError, type RunnerCallbacks } from "@/lib/flasher/runnerSession";
import { createAbortError } from "@/lib/flasher/usbDevice";
import type {
  FlashPlan, FlashStep, LiveDeviceInfo, LogEntry, StepRuntimeStatus, TransferProgress,
} from "@/lib/flasher/types";
import type { ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import { toErrorMessage } from "./flasherCatalogHelpers";
import { probeSession } from "./flasherDeviceCommands";
import {
  closeSessionQuietly, isCommandBlocked, stopPendingUsbActions,
} from "./flasherExecutionActions";
import type {
  ExecutionRunnerContext, ExecutionViewState, ExecutionViewUpdate, WaitingPrompt,
} from "./flasherUsbListeners";
export type { ExecutionRunnerContext, ExecutionViewState, ExecutionViewUpdate, WaitingPrompt };

const localFileTokens = new WeakMap<File, number>();
let nextLocalFileToken = 0;

function getLocalFileToken(file: File): number {
  const existing = localFileTokens.get(file);
  if (existing !== undefined) {
    return existing;
  }
  nextLocalFileToken += 1;
  localFileTokens.set(file, nextLocalFileToken);
  return nextLocalFileToken;
}

function serializeConfirmStep(step: Partial<FlashStep>): Record<string, unknown> {
  const file = step.localFile;
  return {
    id: step.id ?? null, type: step.type ?? null, partition: step.partition ?? null,
    slotPolicy: step.slotPolicy ?? null, rebootTarget: step.rebootTarget ?? null,
    destructive: Boolean(step.destructive), artifactUrl: step.artifactUrl ?? null,
    requiredUsbMode: step.requiredUsbMode ? [...step.requiredUsbMode] : null,
    artifactFilename: step.artifactFilename ?? null, artifactSize: step.artifactSize ?? null,
    artifactMd5: step.artifactMd5 ?? null,
    localFile: file
      ? { name: file.name, size: file.size, lastModified: file.lastModified,
          token: getLocalFileToken(file) } : null,
    fallbackStep: step.fallbackStep ? serializeConfirmStep(step.fallbackStep) : null,
  };
}

export function setConfirmPlanKey(ctx: ExecutionRunnerContext, planKey: string | null): void {
  ctx.confirmPlanKey = planKey;
  ctx.patchView({ confirmOpen: planKey !== null });
}

export function getConfirmPlanKey(plan: FlashPlan): string {
  return JSON.stringify({
    deviceCodename: plan.deviceCodename, topology: plan.topology, mode: plan.mode,
    requiresDestructiveConfirm: plan.requiresDestructiveConfirm,
    destructiveSummary: plan.destructiveSummary, steps: plan.steps.map(serializeConfirmStep),
  });
}

export function canStartPlan(
  ctx: ExecutionRunnerContext, plan: FlashPlan | null): plan is FlashPlan {
  return plan !== null && ctx.deps.isWebUsbSupported() && !isCommandBlocked(ctx) &&
    !ctx.catalog.isBundleBlocked && plan.steps.length > 0 &&
    !plan.issues.some((issue) => issue.severity === "blocker");
}

export function applyRunnerSession(
  ctx: ExecutionRunnerContext, ctrl: AbortController, next: ConnectedUsbSession | null): void {
  if (!ctx.alive() || ctx.abort !== ctrl || (next !== null && ctrl.signal.aborted)) {
    if (next && ctx.session !== next) {
      void closeSessionQuietly(next);
    }
    return;
  }
  const hadSession = ctx.session !== null;
  ctx.session = next;
  ctx.patchView(
    next === null
      ? { liveDevice: null, awaitingAdbAuth: false, ...(hadSession ? { connectError: null } : {}) }
      : { liveDevice: next.info, connectError: null },
  );
}

function createCheckpointWaiter(
  ctx: ExecutionRunnerContext, step: FlashStep, prompt: string, signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || !ctx.alive()) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    ctx.checkpoint?.(true);
    const onAbort = () => settle(true);
    const settle = (aborted?: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (ctx.checkpoint === settle) {
        ctx.checkpoint = null;
        ctx.connectAbort?.abort();
        ctx.connectAbort = null;
        ctx.patchView({ waitingPrompt: null });
      }
      if (aborted) {
        reject(createAbortError());
      } else {
        resolve();
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    ctx.checkpoint = settle;
    ctx.patchView({ waitingPrompt: { step, prompt } });
  });
}

export function buildRunnerCallbacks(
  ctx: ExecutionRunnerContext, ctrl: AbortController, onErrorLogged?: () => void): RunnerCallbacks {
  const isActive = () => ctx.alive() && ctx.abort === ctrl;
  const patch = (next: ExecutionViewUpdate) => {
    if (isActive()) {
      ctx.patchView(next);
    }
  };
  return {
    onStepStatus: (stepId: string, status: StepRuntimeStatus, error?: string) =>
      patch((prev) => ({
        ...prev,
        stepStatuses: { ...prev.stepStatuses, [stepId]: status },
        stepErrors: error ? { ...prev.stepErrors, [stepId]: error } : prev.stepErrors,
      })),
    onProgress: (progress: TransferProgress | null) => patch({ progress }),
    onDeviceChanged: (liveDevice: LiveDeviceInfo | null) => patch({ liveDevice }),
    onWaitingUser: (step: FlashStep, prompt: string) =>
      isActive()
        ? createCheckpointWaiter(ctx, step, prompt, ctrl.signal)
        : Promise.reject(createAbortError()),
    onLog: (level: LogEntry["level"], message: string) => {
      if (isActive()) {
        if (level === "error") {
          onErrorLogged?.();
        }
        ctx.log(level, message);
      }
    },
    onDeltaFallbackSuggested: (step: FlashStep, reason: string) => {
      if (isActive()) {
        ctx.deltaOffer = { step, reason };
        ctx.patchView({ deltaFallbackOffer: ctx.deltaOffer });
        ctx.log("warn", `Delta fallback suggested: ${reason}`);
      }
    },
  };
}

function initializeRunState(ctx: ExecutionRunnerContext, plan: FlashPlan): AbortController {
  stopPendingUsbActions(ctx);
  ctx.confirmPlanKey = null;
  ctx.deltaOffer = null;
  const ctrl = new AbortController();
  ctx.abort = ctrl;
  ctx.setRunning(true);
  ctx.patchView({
    confirmOpen: false, stepErrors: {}, deltaFallbackOffer: null,
    waitingPrompt: null, progress: null, isRunning: true,
    stepStatuses: Object.fromEntries(
      plan.steps.map((step): [string, StepRuntimeStatus] => [step.id, "pending"]),
    ),
  });
  ctx.log("info", `Starting ${plan.mode} plan for ${plan.deviceCodename} (${plan.steps.length}).`);
  return ctrl;
}

export async function runFlashPlanTask(
  ctx: ExecutionRunnerContext, plan: FlashPlan): Promise<void> {
  const ctrl = initializeRunState(ctx, plan);
  let loggedError = false;
  const callbacks = buildRunnerCallbacks(ctx, ctrl, () => {
    loggedError = true;
  });
  try {
    const result = await ctx.deps.executePlan(
      plan, () => ctx.session, (next) => applyRunnerSession(ctx, ctrl, next),
      callbacks, ctrl.signal,
    );
    const active = ctx.alive() && ctx.abort === ctrl && !ctrl.signal.aborted;
    if (active && result.succeeded) {
      ctx.log("success", "Flash plan completed successfully.");
    } else if (active && result.errorMessage && !loggedError) {
      ctx.log("error", result.errorMessage);
    }
  } catch (err: unknown) {
    if (ctx.alive() && ctx.abort === ctrl && !isAbortError(err, ctrl.signal)) {
      ctx.log("error", toErrorMessage(err, "Flash execution interrupted."));
    }
  } finally {
    if (ctx.abort === ctrl) {
      const pending = ctx.checkpoint;
      ctx.checkpoint = null;
      ctx.connectAbort?.abort();
      ctx.connectAbort = null;
      ctx.abort = null;
      ctx.setRunning(false);
      pending?.(true);
      ctx.patchView({ waitingPrompt: null, progress: null, isRunning: false });
    }
  }
}

export type FlashStartOutcome = "started" | "confirm" | "blocked";

export function startFlashPlan(
  ctx: ExecutionRunnerContext, plan: FlashPlan | null, confirmed: boolean): FlashStartOutcome {
  const pendingKey = ctx.confirmPlanKey;
  if (confirmed) {
    setConfirmPlanKey(ctx, null);
  }
  if (!canStartPlan(ctx, plan)) {
    return "blocked";
  }
  const planKey = getConfirmPlanKey(plan);
  if (!confirmed && plan.requiresDestructiveConfirm) {
    setConfirmPlanKey(ctx, planKey);
    return "confirm";
  }
  if (!confirmed || pendingKey === planKey) {
    void runFlashPlanTask(ctx, plan);
    return "started";
  }
  return "blocked";
}

export async function refreshDeviceSession(ctx: ExecutionRunnerContext): Promise<void> {
  if (!ctx.session || isCommandBlocked(ctx)) {
    return;
  }
  try {
    await probeSession(ctx, ctx.session, "Refreshed device properties");
  } catch (err: unknown) {
    if (!isAbortError(err, ctx.unmountSignal)) {
      ctx.log("error", toErrorMessage(err, "Failed to refresh device properties."));
    }
  }
}
