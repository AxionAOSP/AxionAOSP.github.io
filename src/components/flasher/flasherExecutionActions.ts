// SPDX-License-Identifier: Apache-2.0
import type { executeFlashPlan } from "@/lib/flasher/runner";
import type { LiveDeviceInfo, LogEntry } from "@/lib/flasher/types";
import type {
  ConnectedUsbSession, connectAuthorizedUsbDevice, forgetUsbDevice, getWebUsbUnsupportedReason,
  isWebUsbSupported, reconnectAuthorizedUsbDevice, requestAndConnectUsbDevice,
} from "@/lib/flasher/webusbTransport";
import { toErrorMessage } from "./flasherCatalogHelpers";
import type { FallbackCatalogActions } from "./flasherFallbackActions";

export interface FlasherExecutionCatalog extends FallbackCatalogActions {
  autoSelectUsbDevice: (codename: string, fallbackProduct?: string) => void;
  isBundleBlocked: boolean;
}

export interface FlasherExecutionDeps {
  executePlan: typeof executeFlashPlan;
  isWebUsbSupported: typeof isWebUsbSupported;
  getWebUsbUnsupportedReason: typeof getWebUsbUnsupportedReason;
  rebootReconnectDelayMs: number;
  requestUsbSession: typeof requestAndConnectUsbDevice;
  connectAuthorizedUsbSession: typeof connectAuthorizedUsbDevice;
  reconnectUsbSession: typeof reconnectAuthorizedUsbDevice;
  forgetUsbDevice: typeof forgetUsbDevice;
}

export interface ExecutionViewPatch {
  liveDevice?: LiveDeviceInfo | null;
  isConnecting?: boolean;
  awaitingAdbAuth?: boolean;
  connectError?: string | null;
}

export interface ExecutionActionContext {
  connecting: boolean;
  session: ConnectedUsbSession | null;
  connectAbort: AbortController | null;
  activeCommandAbort: AbortController | null;
  rebootAbort: AbortController | null;
  onUsbIdle?: (flushQueued?: boolean) => void;
  isExpectedDevice?: (info: LiveDeviceInfo) => boolean;
  onAutoConnectReset?: () => void;
  readonly unmountSignal: AbortSignal;
  readonly deps: FlasherExecutionDeps;
  readonly catalog: FlasherExecutionCatalog;
  readonly isRunning: () => boolean;
  readonly isWaitingCheckpoint: () => boolean;
  readonly alive: () => boolean;
  readonly patch: (next: ExecutionViewPatch) => void;
  readonly log: (level: LogEntry["level"], message: string) => void;
}

type LinkedAbort = { ctrl: AbortController; detach: () => void };
type ConnectFn = (onAuth: () => void, signal: AbortSignal) => Promise<ConnectedUsbSession | null>;

const disconnectingContexts = new WeakSet<ExecutionActionContext>();
const DISCONNECTED_MSG = "Phone did not finish connecting. Replug the cable and try again.";
const CONNECT_FALLBACK_MSG = "Could not connect to phone. Try again.";

export const closeSessionQuietly = (session?: ConnectedUsbSession | null): Promise<void> =>
  session ? session.close().catch(() => undefined) : Promise.resolve();

export const forgetDeviceQuietly = (
  ctx: ExecutionActionContext, device: USBDevice
): Promise<void> =>
  Promise.resolve().then(() => ctx.deps.forgetUsbDevice(device)).catch(() => undefined);

export const patchIfAlive = (ctx: ExecutionActionContext, next: ExecutionViewPatch): void => {
  if (ctx.alive()) ctx.patch(next);
};

export const syncCatalogFromLiveDevice = (ctx: ExecutionActionContext, info: LiveDeviceInfo) => {
  const codename = info.codename.trim();
  const product = info.product.trim();
  const fallback =
    codename && product && product.toLowerCase() !== codename.toLowerCase() ? product : undefined;
  ctx.catalog.autoSelectUsbDevice(codename || product, fallback);
};

export function createLinkedAbort(parent: AbortSignal): LinkedAbort {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (parent.aborted) ctrl.abort();
  else parent.addEventListener("abort", onAbort, { once: true });
  return { ctrl, detach: () => parent.removeEventListener("abort", onAbort) };
}

export const canConnectUsb = (ctx: ExecutionActionContext): boolean =>
  ctx.alive() && !ctx.connecting && !disconnectingContexts.has(ctx) &&
  ctx.activeCommandAbort === null && (!ctx.isRunning() || ctx.isWaitingCheckpoint());

export const isCommandBlocked = (ctx: ExecutionActionContext): boolean =>
  !ctx.alive() || ctx.isRunning() || ctx.connecting || disconnectingContexts.has(ctx) ||
  ctx.activeCommandAbort !== null || ctx.rebootAbort !== null;

export const canForgetUsbDevice = (
  ctx: ExecutionActionContext, usbDevice: USBDevice, allowDisconnecting = false
): boolean =>
  ctx.alive() && !ctx.isRunning() && !ctx.connecting && ctx.rebootAbort === null &&
  (allowDisconnecting || !disconnectingContexts.has(ctx)) && ctx.session?.usbDevice !== usbDevice;

export function stopPendingUsbActions(ctx: ExecutionActionContext): void {
  ctx.connectAbort?.abort();
  ctx.connectAbort = null;
  ctx.activeCommandAbort?.abort();
  ctx.activeCommandAbort = null;
  ctx.rebootAbort?.abort();
  ctx.rebootAbort = null;
}

export function dropActiveSession(ctx: ExecutionActionContext): Promise<void> {
  const previous = ctx.session;
  ctx.session = null;
  return closeSessionQuietly(previous);
}

export async function releaseSession(ctx: ExecutionActionContext, session: ConnectedUsbSession) {
  if (ctx.session !== session) {
    await closeSessionQuietly(session);
    return;
  }
  patchIfAlive(ctx, { liveDevice: null, awaitingAdbAuth: false, connectError: null });
  await dropActiveSession(ctx);
}

export async function runWithActiveCommand(
  ctx: ExecutionActionContext, task: (signal: AbortSignal) => Promise<void>
): Promise<void> {
  const { ctrl, detach } = createLinkedAbort(ctx.unmountSignal);
  ctx.activeCommandAbort = ctrl;
  try {
    await task(ctrl.signal);
  } finally {
    detach();
    if (ctx.activeCommandAbort === ctrl) ctx.activeCommandAbort = null;
  }
}

const isQuietConnectError = (err: unknown): boolean => {
  let name = "";
  if (err instanceof Error || err instanceof DOMException) name = err.name;
  else if (typeof err === "object" && err !== null && "name" in err && typeof err.name === "string")
    name = err.name;
  return name === "NotFoundError" || name === "AbortError";
};

function reportConnectError(ctx: ExecutionActionContext, err: unknown, fallback: string): void {
  const message = toErrorMessage(err, fallback);
  ctx.log("error", message);
  patchIfAlive(ctx, { connectError: message });
}

function adoptConnectedSession(ctx: ExecutionActionContext, next: ConnectedUsbSession): void {
  ctx.session = next;
  ctx.patch({ liveDevice: next.info, connectError: null });
  const { codename, product, mode, serial } = next.info;
  ctx.log("success", `Connected ${codename.trim() || product.trim() || "device"} ` +
    `(${mode}, serial ${serial || "unknown"}).`);
  syncCatalogFromLiveDevice(ctx, next.info);
  if (!ctx.isExpectedDevice || ctx.isExpectedDevice(next.info)) ctx.onAutoConnectReset?.();
}

function finalizeConnect(
  ctx: ExecutionActionContext, linked: LinkedAbort,
  previous: ConnectedUsbSession | null, flushQueued: boolean
): void {
  const cleared = Boolean(previous && ctx.session === previous && previous.isClosed);
  if (cleared) ctx.session = null;
  linked.detach();
  if (ctx.connectAbort === linked.ctrl) ctx.connectAbort = null;
  ctx.connecting = false;
  patchIfAlive(ctx, {
    ...(cleared ? { liveDevice: null } : {}),
    ...(ctx.session !== null ? { connectError: null } : {}),
    isConnecting: false, awaitingAdbAuth: false,
  });
  ctx.onUsbIdle?.(flushQueued);
}

async function runConnectFlow(
  ctx: ExecutionActionContext, clearError: boolean, connect: ConnectFn
): Promise<boolean> {
  ctx.connecting = true;
  const linked = createLinkedAbort(ctx.unmountSignal);
  ctx.connectAbort = linked.ctrl;
  patchIfAlive(ctx, {
    isConnecting: true, awaitingAdbAuth: false, ...(clearError ? { connectError: null } : {}),
  });
  const previous = ctx.session;
  const isStale = () => !ctx.alive() || linked.ctrl.signal.aborted ||
    (ctx.isRunning() && !ctx.isWaitingCheckpoint()) || ctx.session !== previous;
  const onAuth = () => {
    if (!isStale()) patchIfAlive(ctx, { awaitingAdbAuth: true, connectError: null });
  };
  let flushQueued = true;
  try {
    const next = await connect(onAuth, linked.ctrl.signal);
    if (!next || isStale() || next.isClosed) {
      await closeSessionQuietly(next);
      return false;
    }
    if (next.info.mode === "disconnected") {
      reportConnectError(ctx, null, DISCONNECTED_MSG);
      await closeSessionQuietly(next);
      flushQueued = false;
      return false;
    }
    adoptConnectedSession(ctx, next);
    if (previous && previous !== next && previous.usbDevice !== next.usbDevice) {
      await closeSessionQuietly(previous);
    }
    return true;
  } catch (err: unknown) {
    if (!isStale() && !isQuietConnectError(err)) {
      flushQueued = false;
      reportConnectError(ctx, err, CONNECT_FALLBACK_MSG);
    }
    return false;
  } finally {
    finalizeConnect(ctx, linked, previous, flushQueued);
  }
}

export async function connectUsbSession(ctx: ExecutionActionContext): Promise<void> {
  if (!canConnectUsb(ctx) || !ctx.deps.isWebUsbSupported()) return;
  ctx.onAutoConnectReset?.();
  ctx.rebootAbort?.abort();
  ctx.rebootAbort = null;
  await runConnectFlow(ctx, true, (onAuth, signal) =>
    ctx.deps.requestUsbSession(ctx.log, onAuth, signal)
  );
}

export async function connectAuthorizedSession(
  ctx: ExecutionActionContext, usbDevice: USBDevice
): Promise<boolean> {
  if (!canConnectUsb(ctx) || ctx.session !== null || ctx.rebootAbort !== null ||
      !ctx.deps.isWebUsbSupported()) return false;
  return runConnectFlow(ctx, false, (onAuth, signal) =>
    ctx.deps.connectAuthorizedUsbSession(usbDevice, ctx.log, onAuth, signal)
  );
}

export async function disconnectUsbSession(ctx: ExecutionActionContext): Promise<void> {
  if (ctx.isRunning() || disconnectingContexts.has(ctx)) return;
  ctx.onAutoConnectReset?.();
  stopPendingUsbActions(ctx);
  const previous = ctx.session;
  patchIfAlive(ctx, { liveDevice: null, awaitingAdbAuth: false, connectError: null });
  if (!previous) return;
  disconnectingContexts.add(ctx);
  try {
    await runWithActiveCommand(ctx, async (signal) => {
      await dropActiveSession(ctx);
      const canForget = ctx.alive() && !ctx.isRunning() && ctx.rebootAbort === null &&
        ctx.session?.usbDevice !== previous.usbDevice;
      if (!signal.aborted && canForget) {
        await forgetDeviceQuietly(ctx, previous.usbDevice);
        if (!signal.aborted && ctx.alive()) ctx.log("info", "Disconnected phone.");
      }
    });
  } finally {
    disconnectingContexts.delete(ctx);
  }
}
