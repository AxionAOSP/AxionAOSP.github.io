// SPDX-License-Identifier: Apache-2.0
import type {
  FlashStep, LiveDeviceInfo, LogEntry, StepRuntimeStatus, TransferProgress, UsbConnectionMode,
} from "./types";
import { assertNotAborted, createAbortError, isWebUsbSupported } from "./usbDevice";
import { reconnectAuthorizedUsbDevice, type ConnectedUsbSession } from "./webusbTransport";

export const REBOOT_WAIT_MS = 14_000;
export const IDLE_WAIT_MS = 2_500;
export const CHECKPOINT_WAIT_MS = 1_500;
export const RECONNECT_POLL_MS = 1_100;
const RECENT_BOOT_MS = 35_000;

export const FASTBOOT_MODES: ReadonlySet<UsbConnectionMode> = new Set(["fastboot", "fastbootd"]);
const ADB_MODES: ReadonlySet<UsbConnectionMode> = new Set([
  "adb-device", "adb-recovery", "adb-sideload",
]);
export const ALL_REBOOT_MODES: readonly UsbConnectionMode[] = [...FASTBOOT_MODES, ...ADB_MODES];

export interface RunnerCallbacks {
  onStepStatus: (stepId: string, status: StepRuntimeStatus, error?: string) => void;
  onProgress: (progress: TransferProgress | null) => void;
  onLog: (level: LogEntry["level"], message: string) => void;
  onDeviceChanged: (info: LiveDeviceInfo | null) => void;
  onWaitingUser: (step: FlashStep, prompt: string) => Promise<void>;
  onDeltaFallbackSuggested: (step: FlashStep, reason: string) => void;
}

export interface RunnerSessionContext
  extends Pick<RunnerCallbacks, "onStepStatus" | "onLog" | "onDeviceChanged" | "onWaitingUser"> {
  getSession: () => ConnectedUsbSession | null;
  setSession: (session: ConnectedUsbSession | null) => void;
  signal: AbortSignal;
  lastRebootAt: number | null;
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

export function formatExecutionError(error: unknown, signal: AbortSignal): string {
  if (isAbortError(error, signal)) {
    return "Flashing stopped by user.";
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return String(error);
}

export function waitWithAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export function sleepWithAbort(durationMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  let cancelTimer: () => void = () => undefined;
  const delayPromise = new Promise<void>((resolve) => {
    const timerHandle = setTimeout(resolve, safeMs);
    cancelTimer = () => {
      clearTimeout(timerHandle);
    };
  });
  return waitWithAbort(delayPromise, signal).finally(() => {
    cancelTimer();
  });
}

export async function closeAndClearSession(ctx: RunnerSessionContext): Promise<void> {
  const currentSession = ctx.getSession();
  ctx.setSession(null);
  ctx.onDeviceChanged(null);
  if (currentSession) {
    await currentSession.close().catch(() => undefined);
  }
}

export function formatRequiredModePrompt(modes: readonly UsbConnectionMode[]): string {
  const hasFastboot = modes.some((mode) => FASTBOOT_MODES.has(mode));
  const hasAdb = modes.some((mode) => ADB_MODES.has(mode));
  let lead: string;
  if (modes.length === 0 || (hasFastboot && hasAdb)) {
    lead = "Connect your device in Fastboot or ADB mode";
  } else if (modes.every((mode) => mode === "adb-sideload")) {
    lead = "On your phone, enter Recovery -> Apply update -> Apply from ADB";
  } else if (modes.includes("fastbootd") && !modes.includes("fastboot")) {
    lead = "Wait for userspace fastbootd on your device";
  } else if (modes.includes("fastboot")) {
    lead = "Boot your device into Bootloader / Fastboot mode";
  } else if (modes.includes("adb-recovery")) {
    lead = "Boot your device into Recovery mode";
  } else {
    lead = `Connect your device in ${modes.join(" or ")} mode`;
  }
  return `${lead}, click Check device to authorize USB if needed, then click Continue.`;
}

export function hasUsableMode(
  session: ConnectedUsbSession, modes: readonly UsbConnectionMode[],
): boolean {
  const { mode } = session.info;
  const ready = FASTBOOT_MODES.has(mode)
    ? session.kind === "fastboot" && Boolean(session.fastboot)
    : ADB_MODES.has(mode) && session.kind === "adb" && Boolean(session.adb);
  return !session.isClosed && session.usbDevice.opened && ready
    && (modes.length === 0 || modes.includes(mode));
}

function resolveCurrentIfUsable(
  ctx: RunnerSessionContext, modes: readonly UsbConnectionMode[],
): ConnectedUsbSession | null {
  if (ctx.signal.aborted) {
    return null;
  }
  const latest = ctx.getSession();
  return latest && hasUsableMode(latest, modes) ? latest : null;
}

export async function requestUserCheckpoint(
  ctx: RunnerSessionContext, step: FlashStep, prompt: string,
): Promise<void> {
  assertNotAborted(ctx.signal);
  ctx.onStepStatus(step.id, "waiting-user");
  ctx.onLog("info", prompt);
  await waitWithAbort(ctx.onWaitingUser(step, prompt), ctx.signal);
  assertNotAborted(ctx.signal);
  ctx.onStepStatus(step.id, "running");
}

async function adoptReconnectedSession(
  ctx: RunnerSessionContext, found: ConnectedUsbSession, modes: readonly UsbConnectionMode[],
): Promise<ConnectedUsbSession | null> {
  while (true) {
    if (ctx.signal.aborted || !hasUsableMode(found, modes)) {
      await found.close().catch(() => undefined);
      return resolveCurrentIfUsable(ctx, modes);
    }
    const current = ctx.getSession();
    if (!current || current === found) {
      break;
    }
    if (hasUsableMode(current, modes)) {
      await found.close().catch(() => undefined);
      return resolveCurrentIfUsable(ctx, modes);
    }
    if (current.usbDevice === found.usbDevice && current.isClosed === true) {
      break;
    }
    await closeAndClearSession(ctx);
  }
  ctx.setSession(found);
  ctx.onDeviceChanged(found.info);
  ctx.onLog("info", `Reconnected USB device in ${found.info.mode} mode.`);
  return found;
}

export async function tryReconnectSession(
  ctx: RunnerSessionContext, modes: readonly UsbConnectionMode[], waitMs: number,
): Promise<ConnectedUsbSession | null> {
  const safeWaitMs = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
  const deadline = performance.now() + safeWaitMs;
  while (true) {
    assertNotAborted(ctx.signal);
    const liveSession = ctx.getSession();
    if (liveSession && hasUsableMode(liveSession, modes)) {
      return liveSession;
    }
    if (liveSession) {
      await closeAndClearSession(ctx);
      assertNotAborted(ctx.signal);
      const concurrent = resolveCurrentIfUsable(ctx, modes);
      if (concurrent) {
        return concurrent;
      }
    }
    if (!isWebUsbSupported()) {
      return null;
    }
    const found = await reconnectAuthorizedUsbDevice([...modes], ctx.onLog, undefined, ctx.signal);
    const adopted = found
      ? await adoptReconnectedSession(ctx, found, modes)
      : resolveCurrentIfUsable(ctx, modes);
    if (adopted) {
      return adopted;
    }
    assertNotAborted(ctx.signal);
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      return null;
    }
    await sleepWithAbort(Math.min(RECONNECT_POLL_MS, remainingMs), ctx.signal);
  }
}

export async function ensureSessionMode(
  ctx: RunnerSessionContext, step: FlashStep, modes: readonly UsbConnectionMode[],
): Promise<ConnectedUsbSession> {
  const elapsed =
    ctx.lastRebootAt !== null && Number.isFinite(ctx.lastRebootAt)
      ? performance.now() - ctx.lastRebootAt
      : Number.POSITIVE_INFINITY;
  const isRecentBoot = elapsed >= 0 && elapsed < RECENT_BOOT_MS;
  let found = await tryReconnectSession(ctx, modes, isRecentBoot ? REBOOT_WAIT_MS : IDLE_WAIT_MS);
  while (!found) {
    await requestUserCheckpoint(ctx, step, formatRequiredModePrompt(modes));
    found = await tryReconnectSession(ctx, modes, CHECKPOINT_WAIT_MS);
  }
  return found;
}
