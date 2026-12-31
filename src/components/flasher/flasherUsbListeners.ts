// SPDX-License-Identifier: Apache-2.0
import type {
  FlashStep, LiveDeviceInfo, LogEntry, StepRuntimeStatus, TransferProgress,
} from "@/lib/flasher/types";
import type { DeltaOffer } from "./flasherFallbackActions";
import {
  canConnectUsb, canForgetUsbDevice, connectAuthorizedSession, dropActiveSession,
  forgetDeviceQuietly, stopPendingUsbActions, type ExecutionActionContext,
  type FlasherExecutionCatalog, type FlasherExecutionDeps,
} from "./flasherExecutionActions";

export interface WaitingPrompt {
  step: FlashStep;
  prompt: string;
}

export interface ExecutionViewState {
  liveDevice: LiveDeviceInfo | null;
  isConnecting: boolean;
  awaitingAdbAuth: boolean;
  connectError: string | null;
  isRunning: boolean;
  stepStatuses: Record<string, StepRuntimeStatus>;
  stepErrors: Record<string, string>;
  waitingPrompt: WaitingPrompt | null;
  progress: TransferProgress | null;
  deltaFallbackOffer: DeltaOffer | null;
  confirmOpen: boolean;
}

export type ExecutionViewUpdate =
  | Partial<ExecutionViewState>
  | ((prev: ExecutionViewState) => ExecutionViewState);

export interface ExecutionRunnerContext extends ExecutionActionContext {
  catalog: FlasherExecutionCatalog;
  deps: FlasherExecutionDeps;
  unmountAbort: AbortController;
  unmountSignal: AbortSignal;
  confirmPlanKey: string | null;
  abort: AbortController | null;
  deltaOffer: DeltaOffer | null;
  checkpoint: ((aborted?: boolean) => void) | null;
  lastConnectError?: string | null;
  setRunning: (running: boolean) => void;
  patchView: (next: ExecutionViewUpdate) => void;
}

export const MAX_AUTO_CONNECT_ATTEMPTS = 3;
const MAX_TRACKED_AUTO_CONNECT_DEVICES = 64;
const autoConnectAttempts = new WeakMap<ExecutionRunnerContext, Map<string, number>>();
const probeGenerations = new WeakMap<ExecutionRunnerContext, number>();
const activeChecks = new WeakSet<ExecutionRunnerContext>();
const backgroundReprobes = new WeakSet<ExecutionRunnerContext>();

const getUsbDeviceKey = (device: USBDevice): string =>
  `${device.vendorId}:${device.productId}:${device.serialNumber?.trim() || ""}`;

const hasDeviceAutoConnectBudget = (ctx: ExecutionRunnerContext, device: USBDevice): boolean =>
  (autoConnectAttempts.get(ctx)?.get(getUsbDeviceKey(device)) ?? 0) < MAX_AUTO_CONNECT_ATTEMPTS;

function attemptAutoConnect(ctx: ExecutionRunnerContext, device: USBDevice) {
  if (!hasDeviceAutoConnectBudget(ctx, device)) {
    return null;
  }
  const counts = autoConnectAttempts.get(ctx) ?? new Map<string, number>();
  if (!autoConnectAttempts.has(ctx)) {
    autoConnectAttempts.set(ctx, counts);
  }
  const key = getUsbDeviceKey(device);
  if (counts.size >= MAX_TRACKED_AUTO_CONNECT_DEVICES && !counts.has(key)) {
    const oldest = counts.keys().next().value;
    if (oldest !== undefined) {
      counts.delete(oldest);
    }
  }
  counts.set(key, (counts.get(key) ?? 0) + 1);
  return connectAuthorizedSession(ctx, device);
}

const canAutoConnect = (ctx: ExecutionRunnerContext): boolean =>
  canConnectUsb(ctx) && ctx.session === null && ctx.rebootAbort === null
  && ctx.deps.isWebUsbSupported();

export function stopExecutionAndDropSession(ctx: ExecutionRunnerContext, resetView: boolean) {
  probeGenerations.set(ctx, (probeGenerations.get(ctx) ?? 0) + 1);
  stopPendingUsbActions(ctx);
  ctx.confirmPlanKey = null;
  const activeAbort = ctx.abort;
  const pendingCheckpoint = ctx.checkpoint;
  ctx.abort = null;
  ctx.checkpoint = null;
  ctx.setRunning(false);
  if (resetView) {
    ctx.patchView({
      waitingPrompt: null, progress: null, isRunning: false, confirmOpen: false,
      liveDevice: null, awaitingAdbAuth: false, connectError: null,
    });
  }
  activeAbort?.abort();
  pendingCheckpoint?.(true);
  void dropActiveSession(ctx);
}

export function resetAutoConnectAttempts(ctx: ExecutionRunnerContext): void {
  autoConnectAttempts.get(ctx)?.clear();
}

export function cleanupExecutionContext(ctx: ExecutionRunnerContext): void {
  ctx.unmountAbort.abort();
  stopExecutionAndDropSession(ctx, false);
  autoConnectAttempts.delete(ctx);
}

export function shouldSuppressConnectErrorLog(
  ctx: ExecutionRunnerContext, level: LogEntry["level"], message: string
): boolean {
  return level === "error" && backgroundReprobes.has(ctx)
    && ctx.lastConnectError != null && message === ctx.lastConnectError;
}

export async function probeAuthorizedDevices(
  ctx: ExecutionRunnerContext, isActive: () => boolean = ctx.alive, background = false
): Promise<void> {
  const usb = typeof navigator !== "undefined" ? navigator.usb : undefined;
  if (!usb || typeof usb.getDevices !== "function" || !isActive()
    || !canAutoConnect(ctx) || activeChecks.has(ctx)) {
    return;
  }
  const generation = probeGenerations.get(ctx) ?? 0;
  activeChecks.add(ctx);
  if (background) {
    backgroundReprobes.add(ctx);
  }
  try {
    const devices = await usb.getDevices().catch(() => []);
    for (const device of devices) {
      if (!isActive() || !canAutoConnect(ctx)
        || (probeGenerations.get(ctx) ?? 0) !== generation) {
        break;
      }
      const attempt = attemptAutoConnect(ctx, device);
      if (attempt && await attempt.catch(() => false)) {
        break;
      }
    }
  } finally {
    activeChecks.delete(ctx);
    if (background) {
      backgroundReprobes.delete(ctx);
    }
    ctx.onUsbIdle?.(true);
  }
}

export function reprobeAuthorizedAfterError(ctx: ExecutionRunnerContext): Promise<void> {
  if (!ctx.lastConnectError?.trim() || ctx.session !== null
    || ctx.isRunning() || ctx.connecting) {
    return Promise.resolve();
  }
  return probeAuthorizedDevices(ctx, ctx.alive, true);
}

function handleUsbDisconnect(ctx: ExecutionRunnerContext, device: USBDevice): void {
  if (!ctx.alive()) {
    return;
  }
  const canForget = () => canForgetUsbDevice(ctx, device);
  if (ctx.session?.usbDevice !== device) {
    if (canForget()) {
      void forgetDeviceQuietly(ctx, device);
    }
    return;
  }
  ctx.patchView({ liveDevice: null, awaitingAdbAuth: false, connectError: null });
  const dropped = dropActiveSession(ctx);
  if (canForget()) {
    void dropped.then(() => {
      if (canForget()) {
        return forgetDeviceQuietly(ctx, device);
      }
    });
  }
  ctx.log("warn", "Phone disconnected.");
}

function createUsbProbeScheduler(ctx: ExecutionRunnerContext, isActive: () => boolean) {
  let pending = false;
  let checking = false;
  const isChecking = () => checking || activeChecks.has(ctx);
  const flush = () => {
    if (pending && !isChecking() && !ctx.connecting && ctx.rebootAbort === null) {
      pending = false;
      if (isActive() && canAutoConnect(ctx)) {
        void run();
      }
    }
  };
  const onUsbIdle = (flushQueued = true) => {
    if (!flushQueued) {
      pending = false;
      return;
    }
    flush();
  };
  const run = async () => {
    if (isChecking()) {
      if (isActive()) {
        pending = true;
      }
      return;
    }
    checking = true;
    await probeAuthorizedDevices(ctx, isActive).finally(() => {
      checking = false;
      flush();
    });
  };
  const onConnect = (device: USBDevice) => {
    if (!isActive() || !hasDeviceAutoConnectBudget(ctx, device)) {
      return;
    }
    if (!isChecking() && canAutoConnect(ctx)) {
      pending = false;
      void attemptAutoConnect(ctx, device);
    } else if (isChecking() || ctx.connecting || ctx.rebootAbort !== null) {
      pending = true;
    }
  };
  return { run, onUsbIdle, onConnect };
}

export function attachUsbConnectionListeners(ctx: ExecutionRunnerContext): () => void {
  let mounted = true;
  const isActive = () => mounted && ctx.alive();
  const scheduler = createUsbProbeScheduler(ctx, isActive);
  const reset = () => resetAutoConnectAttempts(ctx);
  ctx.onUsbIdle = scheduler.onUsbIdle;
  ctx.onAutoConnectReset = reset;
  const usb = typeof navigator !== "undefined" ? navigator.usb : undefined;
  const win = typeof window !== "undefined" ? window : undefined;
  const onDisconnect = (event: USBConnectionEvent) => handleUsbDisconnect(ctx, event.device);
  const onConnect = (event: USBConnectionEvent) => scheduler.onConnect(event.device);
  const onPageHide = () => {
    scheduler.onUsbIdle(false);
    stopExecutionAndDropSession(ctx, true);
  };
  usb?.addEventListener?.("disconnect", onDisconnect);
  usb?.addEventListener?.("connect", onConnect);
  win?.addEventListener?.("pagehide", onPageHide);
  void scheduler.run();
  return () => {
    mounted = false;
    scheduler.onUsbIdle(false);
    if (ctx.onUsbIdle === scheduler.onUsbIdle) {
      ctx.onUsbIdle = undefined;
    }
    if (ctx.onAutoConnectReset === reset) {
      ctx.onAutoConnectReset = undefined;
    }
    usb?.removeEventListener?.("disconnect", onDisconnect);
    usb?.removeEventListener?.("connect", onConnect);
    win?.removeEventListener?.("pagehide", onPageHide);
  };
}
