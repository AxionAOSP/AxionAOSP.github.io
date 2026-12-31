// SPDX-License-Identifier: Apache-2.0
import { downloadPackageWithVerify } from "./opfsDownload";
import {
  runAdbSideloadStep, runCheckDeviceStep, runRebootDeviceStep, runVerifyArtifactStep,
  type DeviceStepContext,
} from "./runnerDeviceSteps";
import {
  runCancelSnapshotStep, runFastbootFlashStep, runFastbootUpdatePackageStep,
  runFastbootWipeSuperStep, type FastbootStepContext,
} from "./runnerFastboot";
import {
  closeAndClearSession, ensureSessionMode, formatExecutionError, requestUserCheckpoint,
  type RunnerCallbacks,
} from "./runnerSession";
import type { FlashPlan, FlashStep } from "./types";
import { assertNotAborted } from "./usbDevice";
import type { ConnectedUsbSession } from "./webusbTransport";

export type { RunnerCallbacks } from "./runnerSession";

const MD5_HEX_RE = /^[0-9a-f]{32}$/;
const MD5_PREVIEW_LENGTH = 8;

interface RunnerContext extends Omit<DeviceStepContext, "onDeltaFallbackSuggested">,
  FastbootStepContext, RunnerCallbacks {
  artifacts: Map<string, Blob>;
  verifiedMd5s: WeakMap<Blob, string>;
  cleanups: Set<() => Promise<void>>;
}

function cacheArtifact(ctx: RunnerContext, step: FlashStep, blob: Blob): void {
  const keys = [step.id, step.artifactFilename, step.localFile?.name, step.artifactUrl?.trim()];
  for (const key of keys) {
    if (key) {
      ctx.artifacts.set(key, blob);
    }
  }
}

async function downloadStepArtifact(ctx: RunnerContext, step: FlashStep) {
  assertNotAborted(ctx.signal);
  const url = step.artifactUrl?.trim() ?? "";
  if (!url) {
    throw new Error(`Missing download URL for step "${step.title}".`);
  }
  const expectedMd5 = step.artifactMd5?.trim().toLowerCase() ?? "";
  const expectedSize = step.artifactSize ?? 0;
  try {
    const result = await downloadPackageWithVerify({
      url,
      filename: step.artifactFilename ?? step.id,
      expectedSize: Number.isFinite(expectedSize) && expectedSize > 0 ? expectedSize : undefined,
      expectedMd5: MD5_HEX_RE.test(expectedMd5) ? expectedMd5 : undefined,
      onProgress: ctx.onProgress,
      signal: ctx.signal,
    });
    ctx.cleanups.add(result.cleanup);
    assertNotAborted(ctx.signal);
    cacheArtifact(ctx, step, result.blob);
    if (result.md5) {
      ctx.verifiedMd5s.set(result.blob, result.md5.toLowerCase());
    }
    return result;
  } finally {
    ctx.onProgress(null);
  }
}

async function resolveStepBlob(ctx: RunnerContext, step: FlashStep): Promise<Blob> {
  const url = step.artifactUrl?.trim() ?? "";
  const byName = step.artifactFilename ? ctx.artifacts.get(step.artifactFilename) : undefined;
  const fallback = byName ?? ctx.artifacts.get(step.id);
  const cachedBlob = step.localFile ?? (url ? ctx.artifacts.get(url) : fallback);
  if (cachedBlob) {
    return cachedBlob;
  }
  if (url) {
    const result = await downloadStepArtifact(ctx, step);
    return result.blob;
  }
  throw new Error(`No file or downloaded artifact available for "${step.title}".`);
}

async function runDownloadArtifactStep(ctx: RunnerContext, step: FlashStep): Promise<void> {
  if (step.localFile) {
    cacheArtifact(ctx, step, step.localFile);
    ctx.onLog("info", `Using local file ${step.localFile.name}.`);
    return;
  }
  const name = step.artifactFilename ?? step.id;
  ctx.onLog("info", `Downloading ${name}...`);
  const result = await downloadStepArtifact(ctx, step);
  const message = result.md5
    ? `Verified ${name} (MD5 ${result.md5.slice(0, MD5_PREVIEW_LENGTH)}).`
    : `Downloaded ${name} (${result.blob.size} bytes).`;
  ctx.onLog("success", message);
}

type StepHandler = (ctx: RunnerContext, step: FlashStep) => Promise<void>;

const STEP_HANDLERS: Record<FlashStep["type"], StepHandler> = {
  "check-device": runCheckDeviceStep,
  "cancel-snapshot": runCancelSnapshotStep,
  "download-artifact": runDownloadArtifactStep,
  "verify-artifact": runVerifyArtifactStep,
  "fastboot-flash": runFastbootFlashStep,
  "fastboot-wipe-super": runFastbootWipeSuperStep,
  "fastboot-updatepackage": runFastbootUpdatePackageStep,
  "reboot-device": runRebootDeviceStep,
  "manual-checkpoint": (ctx, step) => requestUserCheckpoint(ctx, step, step.detail),
  "adb-sideload": runAdbSideloadStep,
  complete: async (ctx) => {
    ctx.onLog("success", "Flashing finished.");
  },
};

type RunnerContextInput = {
  plan: FlashPlan;
  getSession: () => ConnectedUsbSession | null;
  setSession: (session: ConnectedUsbSession | null) => void;
  callbacks: RunnerCallbacks;
  signal: AbortSignal;
};

function createRunnerContext(opts: RunnerContextInput): RunnerContext {
  const ctx: RunnerContext = {
    ...opts.callbacks,
    plan: opts.plan,
    signal: opts.signal,
    getSession: opts.getSession,
    setSession: opts.setSession,
    artifacts: new Map<string, Blob>(),
    verifiedMd5s: new WeakMap<Blob, string>(),
    cleanups: new Set<() => Promise<void>>(),
    lastRebootAt: null,
    ensureSessionMode: (step, modes) => ensureSessionMode(ctx, step, modes),
    closeAndClearSession: () => closeAndClearSession(ctx),
    resolveStepBlob: (step) => resolveStepBlob(ctx, step),
    getVerifiedMd5: (blob) => ctx.verifiedMd5s.get(blob),
    setVerifiedMd5: (blob, md5) => {
      ctx.verifiedMd5s.set(blob, md5);
    },
    setLastRebootAt: (timestamp) => {
      ctx.lastRebootAt = timestamp;
    },
    markRebooted: () => {
      ctx.lastRebootAt = performance.now();
    },
  };
  return ctx;
}

async function runPlanSteps(ctx: RunnerContext) {
  let activeStep: FlashStep | null = null;
  try {
    for (const step of ctx.plan.steps) {
      assertNotAborted(ctx.signal);
      activeStep = step;
      ctx.onStepStatus(step.id, "running");
      if (!Object.hasOwn(STEP_HANDLERS, step.type)) {
        throw new Error(`Unsupported flash step type: ${String(step.type)}`);
      }
      await STEP_HANDLERS[step.type](ctx, step);
      assertNotAborted(ctx.signal);
      ctx.onStepStatus(step.id, "done");
      activeStep = null;
    }
    return { succeeded: true };
  } catch (error) {
    const errorMessage = formatExecutionError(error, ctx.signal);
    ctx.onProgress(null);
    if (activeStep) {
      ctx.onStepStatus(activeStep.id, "failed", errorMessage);
    }
    ctx.onLog("error", activeStep ? `${activeStep.title}: ${errorMessage}` : errorMessage);
    const failedStep = activeStep ? { failedStepId: activeStep.id } : {};
    return { succeeded: false, ...failedStep, errorMessage };
  }
}

type FlashPlanResult = {
  succeeded: boolean;
  failedStepId?: string;
  errorMessage?: string;
};

export async function executeFlashPlan(
  plan: FlashPlan,
  getSession: () => ConnectedUsbSession | null,
  setSession: (session: ConnectedUsbSession | null) => void,
  callbacks: RunnerCallbacks,
  signal: AbortSignal,
): Promise<FlashPlanResult> {
  const blockers = plan.issues
    .filter((issue) => issue.severity === "blocker")
    .map((item) => item.title.trim() || item.detail.trim() || item.id);
  if (blockers.length > 0) {
    const errorMessage =
      `Cannot start flashing while blocking issue(s) remain: ${blockers.join("; ")}`;
    callbacks.onLog("error", errorMessage);
    return { succeeded: false, errorMessage };
  }
  if (plan.steps.length === 0) {
    const errorMessage = "Cannot execute an empty flash plan.";
    callbacks.onLog("error", errorMessage);
    return { succeeded: false, errorMessage };
  }
  const ctx = createRunnerContext({ plan, getSession, setSession, callbacks, signal });
  try {
    return await runPlanSteps(ctx);
  } finally {
    const cleanups = [...ctx.cleanups];
    ctx.cleanups.clear();
    ctx.artifacts.clear();
    await Promise.allSettled(cleanups.map((cleanup) => cleanup()));
    callbacks.onProgress(null);
  }
}
