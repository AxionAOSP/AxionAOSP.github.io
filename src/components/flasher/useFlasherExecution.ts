// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { executeFlashPlan } from "@/lib/flasher/runner";
import {
  connectAuthorizedUsbDevice, forgetUsbDevice, getWebUsbUnsupportedReason, isWebUsbSupported,
  reconnectAuthorizedUsbDevice, requestAndConnectUsbDevice,
} from "@/lib/flasher/webusbTransport";
import type {
  FlashPlan, LiveDeviceInfo, LogEntry, PreFlightRecoveryAction,
} from "@/lib/flasher/types";
import { cancelSnapshot, rebootDevice } from "./flasherDeviceCommands";
import {
  connectUsbSession, disconnectUsbSession,
  type FlasherExecutionCatalog, type FlasherExecutionDeps,
} from "./flasherExecutionActions";
import {
  refreshDeviceSession, setConfirmPlanKey, startFlashPlan, type FlashStartOutcome,
} from "./flasherExecutionRunner";
import {
  applyDeltaFallback, dispatchRecoveryAction,
  type FallbackActionContext, type QuickRebootTarget,
} from "./flasherFallbackActions";
import {
  attachUsbConnectionListeners, cleanupExecutionContext, reprobeAuthorizedAfterError,
  resetAutoConnectAttempts, shouldSuppressConnectErrorLog, type ExecutionRunnerContext,
  type ExecutionViewState, type ExecutionViewUpdate, type WaitingPrompt,
} from "./flasherUsbListeners";

export type { FlasherExecutionCatalog, FlasherExecutionDeps, QuickRebootTarget, WaitingPrompt };

export interface UseFlasherExecutionOptions {
  mountedRef: RefObject<boolean>;
  isRunningRef: RefObject<boolean>;
  appendLog: (level: LogEntry["level"], message: string) => void;
  catalog: FlasherExecutionCatalog;
  deps?: Partial<FlasherExecutionDeps>;
  expectedDeviceCodename?: string | null;
  isExpectedDevice?: (info: LiveDeviceInfo) => boolean;
}
export interface UseFlasherExecutionResult extends ExecutionViewState {
  webUsbSupported: boolean;
  webUsbReason: string | null;
  resetStepState: () => void;
  handleConnectUsb: () => Promise<void>;
  handleDisconnectUsb: () => Promise<void>;
  handleRefreshDevice: () => Promise<void>;
  handleCancelSnapshot: () => Promise<void>;
  handleReboot: (target: QuickRebootTarget) => Promise<void>;
  handleCancelConfirm: () => void;
  handleApplyRecoveryAction: (action: PreFlightRecoveryAction) => void;
  handleStartFlash: (plan: FlashPlan | null) => FlashStartOutcome;
  handleCancelFlash: () => void;
  handleConfirmFlash: (plan: FlashPlan | null) => FlashStartOutcome;
  handleContinueCheckpoint: () => void;
  handleAcceptDeltaFallback: () => void;
}
interface HookExecutionContext extends ExecutionRunnerContext {
  options: UseFlasherExecutionOptions;
}

const DEFAULT_REBOOT_RECONNECT_DELAY_MS = 3500;
const INITIAL_VIEW_STATE: ExecutionViewState = {
  liveDevice: null, isConnecting: false, awaitingAdbAuth: false, connectError: null,
  isRunning: false, stepStatuses: {}, stepErrors: {}, waitingPrompt: null, progress: null,
  deltaFallbackOffer: null, confirmOpen: false,
};
const DEFAULT_DEPS: FlasherExecutionDeps = {
  executePlan: executeFlashPlan, isWebUsbSupported, getWebUsbUnsupportedReason,
  requestUsbSession: requestAndConnectUsbDevice,
  connectAuthorizedUsbSession: connectAuthorizedUsbDevice,
  reconnectUsbSession: reconnectAuthorizedUsbDevice,
  forgetUsbDevice,
  rebootReconnectDelayMs: DEFAULT_REBOOT_RECONNECT_DELAY_MS,
};
const subscribeNoop = () => () => undefined;
const serverSupported = (): boolean => true;
const serverReason = (): string | null => null;

function createExecutionContext(
  initial: UseFlasherExecutionOptions, setView: Dispatch<SetStateAction<ExecutionViewState>>
): HookExecutionContext {
  const unmountAbort = new AbortController();
  const patchView = (next: ExecutionViewUpdate) => {
    if (!ctx.alive()) {
      return;
    }
    if (typeof next !== "function" && next.connectError !== undefined) {
      ctx.lastConnectError =
        next.connectError && next.connectError.trim() ? next.connectError : null;
    }
    setView((prev) => (typeof next === "function" ? next(prev) : { ...prev, ...next }));
  };
  const ctx: HookExecutionContext = {
    options: initial, deps: { ...DEFAULT_DEPS, ...initial.deps }, catalog: initial.catalog,
    unmountAbort, unmountSignal: unmountAbort.signal, connecting: false, confirmPlanKey: null,
    session: null, abort: null, connectAbort: null, activeCommandAbort: null, rebootAbort: null,
    checkpoint: null, deltaOffer: null, lastConnectError: null,
    isRunning: () => ctx.options.isRunningRef.current,
    setRunning: (running) => {
      ctx.options.isRunningRef.current = running;
    },
    isWaitingCheckpoint: () => ctx.checkpoint !== null,
    isExpectedDevice: (info) => ctx.options.isExpectedDevice?.(info) ?? true,
    alive: () => ctx.options.mountedRef.current && !ctx.unmountSignal.aborted,
    patch: patchView, patchView,
    log: (level, message) => {
      if (ctx.alive() && !shouldSuppressConnectErrorLog(ctx, level, message)) {
        ctx.options.appendLog(level, message);
      }
    },
  };
  return ctx;
}
function buildFallbackContext(ctx: HookExecutionContext): FallbackActionContext {
  return {
    alive: ctx.alive, isRunning: ctx.isRunning, deltaOffer: ctx.deltaOffer, log: ctx.log,
    catalog: ctx.catalog,
    onCancelSnapshot: () => {
      cancelSnapshot(ctx);
    },
    onReboot: (target) => {
      rebootDevice(ctx, target);
    },
    clearDeltaOffer: () => {
      ctx.deltaOffer = null;
      ctx.patchView({ deltaFallbackOffer: null });
    },
  };
}
function resetExecutionStepState(ctx: HookExecutionContext) {
  if (ctx.alive() && !ctx.isRunning()) {
    ctx.confirmPlanKey = null;
    ctx.deltaOffer = null;
    ctx.patchView({
      confirmOpen: false, stepStatuses: {}, stepErrors: {}, deltaFallbackOffer: null,
    });
  }
}

function acceptExecutionDeltaFallback(ctx: HookExecutionContext) {
  if (ctx.alive() && !ctx.isRunning()) {
    applyDeltaFallback(buildFallbackContext(ctx));
    resetExecutionStepState(ctx);
  }
}

function cancelExecutionFlash(ctx: HookExecutionContext) {
  if (ctx.abort && !ctx.abort.signal.aborted) {
    ctx.connectAbort?.abort();
    ctx.connectAbort = null;
    ctx.abort.abort();
    ctx.checkpoint?.(true);
    ctx.log("warn", "Cancellation requested by user.");
  }
}

function attachReturnListeners(ctx: HookExecutionContext): () => void {
  const targetWindow = typeof window !== "undefined" ? window : undefined;
  const targetDocument = typeof document !== "undefined" ? document : undefined;
  const onFocus = () => {
    reprobeAuthorizedAfterError(ctx);
  };
  const onVisibilityChange = () => {
    if (targetDocument?.visibilityState === "visible") {
      reprobeAuthorizedAfterError(ctx);
    }
  };
  targetWindow?.addEventListener?.("focus", onFocus);
  targetDocument?.addEventListener?.("visibilitychange", onVisibilityChange);
  return () => {
    targetWindow?.removeEventListener?.("focus", onFocus);
    targetDocument?.removeEventListener?.("visibilitychange", onVisibilityChange);
  };
}
export function useFlasherExecution(
  options: UseFlasherExecutionOptions
): UseFlasherExecutionResult {
  const [view, setView] = useState<ExecutionViewState>(INITIAL_VIEW_STATE);
  const ctxRef = useRef<HookExecutionContext | null>(null);
  const optionsRef = useRef(options);
  const getCtx = useCallback(() => {
    if (ctxRef.current === null) {
      ctxRef.current = createExecutionContext(optionsRef.current, setView);
    }
    return ctxRef.current;
  }, []);
  const checkSupported = options.deps?.isWebUsbSupported ?? isWebUsbSupported;
  const checkReason = options.deps?.getWebUsbUnsupportedReason ?? getWebUsbUnsupportedReason;
  const webUsbSupported = useSyncExternalStore(subscribeNoop, checkSupported, serverSupported);
  const webUsbReason = useSyncExternalStore(subscribeNoop, checkReason, serverReason);
  const prevCodenameRef = useRef<string | null>(options.expectedDeviceCodename ?? null);
  useEffect(() => {
    optionsRef.current = options;
    const ctx = getCtx();
    ctx.options = options;
    ctx.catalog = options.catalog;
    ctx.deps = { ...DEFAULT_DEPS, ...options.deps };
  }, [getCtx, options]);
  useEffect(() => {
    const nextCodename = options.expectedDeviceCodename ?? null;
    if (prevCodenameRef.current !== nextCodename) {
      prevCodenameRef.current = nextCodename;
      resetAutoConnectAttempts(getCtx());
    }
  }, [getCtx, options.expectedDeviceCodename]);
  useEffect(() => {
    const ctx = getCtx();
    if (ctx.unmountAbort.signal.aborted) {
      ctx.unmountAbort = new AbortController();
      ctx.unmountSignal = ctx.unmountAbort.signal;
    }
    const detach = attachUsbConnectionListeners(ctx);
    const detachReturn = attachReturnListeners(ctx);
    return () => {
      detachReturn();
      detach();
      cleanupExecutionContext(ctx);
    };
  }, [getCtx]);
  const actions = useMemo(() => {
    const acceptFallback = () => acceptExecutionDeltaFallback(getCtx());
    return {
      resetStepState: () => resetExecutionStepState(getCtx()),
      handleCancelFlash: () => cancelExecutionFlash(getCtx()),
      handleAcceptDeltaFallback: acceptFallback,
      handleConnectUsb: () => connectUsbSession(getCtx()),
      handleDisconnectUsb: () => disconnectUsbSession(getCtx()),
      handleRefreshDevice: () => refreshDeviceSession(getCtx()),
      handleCancelSnapshot: () => cancelSnapshot(getCtx()),
      handleReboot: (target: QuickRebootTarget) => rebootDevice(getCtx(), target),
      handleCancelConfirm: () => setConfirmPlanKey(getCtx(), null),
      handleApplyRecoveryAction: (action: PreFlightRecoveryAction) =>
        dispatchRecoveryAction(buildFallbackContext(getCtx()), action, acceptFallback),
      handleStartFlash: (plan: FlashPlan | null) => startFlashPlan(getCtx(), plan, false),
      handleConfirmFlash: (plan: FlashPlan | null) => startFlashPlan(getCtx(), plan, true),
      handleContinueCheckpoint: () => getCtx().checkpoint?.(false),
    };
  }, [getCtx]);
  return { ...view, webUsbSupported, webUsbReason, ...actions };
}
