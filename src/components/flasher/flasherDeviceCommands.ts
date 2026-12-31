// SPDX-License-Identifier: Apache-2.0
import { FastbootCommandError } from "@/lib/flasher/fastbootHelpers";
import { isAbortError, sleepWithAbort, waitWithAbort } from "@/lib/flasher/runnerSession";
import type { LiveDeviceInfo, UsbConnectionMode } from "@/lib/flasher/types";
import type { ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import { toErrorMessage } from "./flasherCatalogHelpers";
import {
  closeSessionQuietly,
  createLinkedAbort,
  isCommandBlocked,
  patchIfAlive,
  releaseSession,
  runWithActiveCommand,
  syncCatalogFromLiveDevice,
  type ExecutionActionContext,
} from "./flasherExecutionActions";
import type { QuickRebootTarget } from "./flasherFallbackActions";

const EXPECTED_MODES_AFTER_REBOOT: Record<QuickRebootTarget, UsbConnectionMode[]> = {
  bootloader: ["fastboot"],
  fastboot: ["fastbootd", "fastboot"],
  system: ["adb-device"],
  recovery: ["adb-recovery", "adb-sideload"],
  sideload: ["adb-sideload", "adb-recovery"],
};

async function runCheck(
  ctx: ExecutionActionContext,
  session: ConnectedUsbSession,
  signal: AbortSignal,
  logPrefix?: string,
): Promise<void> {
  const deviceCheck = session.fastboot?.probeDevice(signal) ?? session.adb?.probeDevice(signal);
  if (!deviceCheck) {
    return;
  }
  const holder: { info: LiveDeviceInfo | null } = { info: null };
  try {
    await waitWithAbort(
      deviceCheck.then((result) => {
        holder.info = result;
      }),
      signal,
    );
  } catch (error: unknown) {
    await releaseSession(ctx, session);
    throw error;
  }
  if (
    holder.info &&
    ctx.alive() &&
    !signal.aborted &&
    ctx.session === session &&
    !session.isClosed
  ) {
    session.info = holder.info;
    ctx.patch({ liveDevice: holder.info });
    syncCatalogFromLiveDevice(ctx, holder.info);
    if (logPrefix) {
      ctx.log("info", `${logPrefix} (${holder.info.mode}).`);
    }
  }
}

export async function probeSession(
  ctx: ExecutionActionContext,
  session: ConnectedUsbSession,
  logPrefix?: string,
): Promise<void> {
  if (session.isClosed || ctx.session !== session || isCommandBlocked(ctx)) {
    return;
  }
  await runWithActiveCommand(ctx, (signal) => runCheck(ctx, session, signal, logPrefix));
}

export async function sendSessionReboot(
  session: ConnectedUsbSession,
  target: QuickRebootTarget,
  log: ExecutionActionContext["log"],
  signal?: AbortSignal,
): Promise<void> {
  if (session.fastboot) {
    if (target === "sideload") {
      log("info", "Fastboot cannot boot directly to sideload. Rebooting to recovery instead.");
    }
    await session.fastboot.reboot(target === "sideload" ? "recovery" : target, signal);
    return;
  }
  if (session.adb) {
    const rebootPromise = session.adb.reboot(target);
    await (signal ? waitWithAbort(rebootPromise, signal) : rebootPromise);
    return;
  }
  throw new Error("USB transport is unavailable for reboot.");
}

async function reconnectAfterReboot(
  ctx: ExecutionActionContext,
  target: QuickRebootTarget,
  controller: AbortController,
): Promise<void> {
  const isStale = () =>
    !ctx.alive() || controller.signal.aborted || ctx.isRunning() || ctx.session !== null;
  await sleepWithAbort(ctx.deps.rebootReconnectDelayMs, controller.signal)
    .catch(() => undefined);
  const found = isStale()
    ? null
    : await ctx.deps
        .reconnectUsbSession(
          EXPECTED_MODES_AFTER_REBOOT[target],
          ctx.log,
          () => {
            if (!isStale()) {
              patchIfAlive(ctx, { awaitingAdbAuth: true, connectError: null });
            }
          },
          controller.signal,
        )
        .catch(() => null);
  const isActive = ctx.rebootAbort === controller;
  if (!isStale() && found && !found.isClosed && found.info.mode !== "disconnected") {
    ctx.session = found;
    ctx.patch({ liveDevice: found.info, awaitingAdbAuth: false, connectError: null });
    ctx.log("success", `Reconnected after reboot (${found.info.mode}).`);
    syncCatalogFromLiveDevice(ctx, found.info);
    return;
  }
  if (isActive) {
    patchIfAlive(ctx, { awaitingAdbAuth: false });
  }
  await closeSessionQuietly(found);
}

export async function rebootDevice(
  ctx: ExecutionActionContext,
  target: QuickRebootTarget,
): Promise<void> {
  if (isCommandBlocked(ctx)) {
    return;
  }
  const session = ctx.session;
  if (!session || session.isClosed) {
    ctx.log("warn", "Connect a USB device before rebooting.");
    return;
  }
  const { ctrl, detach } = createLinkedAbort(ctx.unmountSignal);
  ctx.rebootAbort = ctrl;
  try {
    await sendSessionReboot(session, target, ctx.log, ctrl.signal);
    await releaseSession(ctx, session);
    if (ctx.alive() && !ctrl.signal.aborted) {
      ctx.log("info", `Sent reboot to ${target}. Waiting for phone to reconnect.`);
      await reconnectAfterReboot(ctx, target, ctrl);
    }
  } catch (error: unknown) {
    if (!(error instanceof FastbootCommandError) || session.isClosed || !ctx.alive()) {
      await releaseSession(ctx, session);
    }
    if (ctx.alive() && !ctrl.signal.aborted) {
      ctx.log("error", toErrorMessage(error, `Reboot to ${target} failed.`));
    }
  } finally {
    detach();
    if (ctx.rebootAbort === ctrl) {
      ctx.rebootAbort = null;
    }
    ctx.onUsbIdle?.();
  }
}

export async function cancelSnapshot(ctx: ExecutionActionContext): Promise<void> {
  if (isCommandBlocked(ctx)) {
    return;
  }
  const session = ctx.session;
  if (!session?.fastboot || session.isClosed) {
    ctx.log("warn", "Connect in Fastboot mode to cancel a pending system update.");
    return;
  }
  const fastboot = session.fastboot;
  await runWithActiveCommand(ctx, async (signal) => {
    try {
      await fastboot.cancelSnapshotUpdate(signal);
    } catch (error: unknown) {
      if (!(error instanceof FastbootCommandError) || session.isClosed || !ctx.alive()) {
        await releaseSession(ctx, session);
      }
      if (ctx.alive() && !isAbortError(error, signal)) {
        ctx.log("error", toErrorMessage(error, "Failed to cancel pending snapshot update."));
      }
      return;
    }
    if (!ctx.alive() || signal.aborted || ctx.session !== session || session.isClosed) {
      return;
    }
    try {
      await runCheck(ctx, session, signal);
    } catch (error: unknown) {
      if (ctx.alive() && !isAbortError(error, signal)) {
        ctx.log(
          "warn",
          toErrorMessage(error, "Snapshot cancelled, but device refresh failed."),
        );
      }
    }
  });
}
