// SPDX-License-Identifier: Apache-2.0
import {
  ALL_REBOOT_MODES, closeAndClearSession, ensureSessionMode, formatExecutionError,
  isAbortError, waitWithAbort, type RunnerSessionContext,
} from "./runnerSession";
import { StreamingMd5 } from "./streamingMd5";
import type {
  FlashStep, LiveDeviceInfo, TransferProgress, UsbConnectionMode,
} from "./types";
import { assertNotAborted } from "./usbDevice";
import type { ConnectedUsbSession } from "./webusbTransport";

const MD5_HEX_RE = /^[0-9a-f]{32}$/i;
const MD5_PREVIEW_LENGTH = 8;
const MD5_CHUNK_BYTES = 4 * 1024 * 1024;
const SIDELOAD_MODES: readonly UsbConnectionMode[] = ["adb-sideload"];

export interface DeviceStepContext extends RunnerSessionContext {
  onProgress: (progress: TransferProgress | null) => void;
  resolveStepBlob: (step: FlashStep) => Promise<Blob>;
  getVerifiedMd5: (blob: Blob) => string | undefined;
  setVerifiedMd5: (blob: Blob, md5: string) => void;
  setLastRebootAt: (timestamp: number) => void;
  onDeltaFallbackSuggested?: (step: FlashStep, reason: string) => void;
}

async function closeStepSession(
  ctx: DeviceStepContext, session: ConnectedUsbSession,
): Promise<void> {
  if (ctx.getSession() === session) {
    await closeAndClearSession(ctx);
    return;
  }
  await session.close().catch(() => undefined);
}

async function probeSessionWithAbort(
  ctx: DeviceStepContext, session: ConnectedUsbSession,
): Promise<LiveDeviceInfo> {
  const probePromise = session.fastboot
    ? session.fastboot.probeDevice(ctx.signal)
    : session.adb?.probeDevice(ctx.signal);
  if (!probePromise) {
    throw new Error("Connected USB session does not support device probing.");
  }
  let probed: LiveDeviceInfo | null = null;
  try {
    await waitWithAbort(
      probePromise.then((result) => {
        probed = result;
      }),
      ctx.signal,
    );
  } catch (error) {
    await closeStepSession(ctx, session);
    throw error;
  }
  if (!probed) {
    throw new Error("Device probe returned no device metadata.");
  }
  return probed;
}

async function computeBlobMd5(blob: Blob, signal: AbortSignal): Promise<string> {
  const hasher = new StreamingMd5();
  for (let offset = 0; offset < blob.size; offset += MD5_CHUNK_BYTES) {
    assertNotAborted(signal);
    const chunkEnd = Math.min(offset + MD5_CHUNK_BYTES, blob.size);
    const buffer = await blob.slice(offset, chunkEnd).arrayBuffer();
    assertNotAborted(signal);
    hasher.update(new Uint8Array(buffer));
  }
  return hasher.digestHex();
}

export async function runCheckDeviceStep(
  ctx: DeviceStepContext, step: FlashStep,
): Promise<void> {
  assertNotAborted(ctx.signal);
  const modes = step.requiredUsbMode?.length ? step.requiredUsbMode : ALL_REBOOT_MODES;
  const session = await ensureSessionMode(ctx, step, modes);
  assertNotAborted(ctx.signal);
  const info = await probeSessionWithAbort(ctx, session);
  assertNotAborted(ctx.signal);
  if (ctx.getSession() !== session) {
    throw new Error("USB device disconnected during device probe.");
  }
  if (session.isClosed || !session.usbDevice.opened) {
    await closeAndClearSession(ctx);
    throw new Error("USB device disconnected during device probe.");
  }
  session.info = info;
  ctx.onDeviceChanged(info);
  if (!modes.includes(info.mode)) {
    throw new Error(`Connected device is in ${info.mode} mode; expected ${modes.join(" or ")}.`);
  }
  const label = info.codename || info.serial || "device";
  ctx.onLog("info", `Verified ${label} (${info.mode}).`);
}

export async function runVerifyArtifactStep(
  ctx: DeviceStepContext, step: FlashStep,
): Promise<void> {
  assertNotAborted(ctx.signal);
  const blob = await ctx.resolveStepBlob(step);
  assertNotAborted(ctx.signal);
  if (!Number.isFinite(blob.size) || blob.size <= 0) {
    throw new Error(`Artifact for "${step.title}" is empty.`);
  }
  const label = step.artifactFilename ?? step.localFile?.name ?? step.id;
  const expectedMd5 = step.artifactMd5?.trim() ?? "";
  if (MD5_HEX_RE.test(expectedMd5)) {
    const cachedMd5 = ctx.getVerifiedMd5(blob)?.trim() || undefined;
    const actualMd5 = cachedMd5 ?? await computeBlobMd5(blob, ctx.signal);
    if (actualMd5.toLowerCase() !== expectedMd5.toLowerCase()) {
      const expectedShort = expectedMd5.slice(0, MD5_PREVIEW_LENGTH);
      const actualShort = actualMd5.slice(0, MD5_PREVIEW_LENGTH);
      throw new Error(
        `MD5 mismatch for "${label}": expected ${expectedShort}, got ${actualShort}.`,
      );
    }
    if (!cachedMd5) {
      ctx.setVerifiedMd5(blob, actualMd5);
    }
    ctx.onLog("info", `Verified ${label} (MD5 ${actualMd5.slice(0, MD5_PREVIEW_LENGTH)}).`);
    return;
  }
  ctx.onLog("info", `Verified ${label} (${blob.size} bytes).`);
}

export async function runRebootDeviceStep(
  ctx: DeviceStepContext, step: FlashStep,
): Promise<void> {
  assertNotAborted(ctx.signal);
  const modes = step.requiredUsbMode?.length ? step.requiredUsbMode : ALL_REBOOT_MODES;
  const session = await ensureSessionMode(ctx, step, modes);
  assertNotAborted(ctx.signal);
  const fastboot = session.kind === "fastboot" ? session.fastboot : undefined;
  const adb = session.kind === "adb" ? session.adb : undefined;
  if (!fastboot && !adb) {
    throw new Error("USB transport is unavailable for reboot.");
  }
  const target = step.rebootTarget ?? "system";
  ctx.onLog("info", `Rebooting device to ${target}...`);
  try {
    if (fastboot) {
      const rebootToRecovery = target === "sideload" || target === "sideload-auto-reboot";
      if (rebootToRecovery) {
        ctx.onLog("warn", "Fastboot cannot reboot to sideload; rebooting to recovery.");
      }
      const fbTarget = rebootToRecovery ? "recovery" : target;
      await waitWithAbort(fastboot.reboot(fbTarget, ctx.signal), ctx.signal);
    } else if (adb) {
      await waitWithAbort(adb.reboot(target), ctx.signal);
    }
  } finally {
    await closeStepSession(ctx, session);
    ctx.setLastRebootAt(performance.now());
  }
  assertNotAborted(ctx.signal);
}

export async function runAdbSideloadStep(
  ctx: DeviceStepContext, step: FlashStep,
): Promise<void> {
  assertNotAborted(ctx.signal);
  const blob = await ctx.resolveStepBlob(step);
  assertNotAborted(ctx.signal);
  const session = await ensureSessionMode(ctx, step, SIDELOAD_MODES);
  assertNotAborted(ctx.signal);
  const adb = session.adb;
  if (!adb) {
    throw new Error("ADB transport is unavailable for sideloading.");
  }
  const label = step.artifactFilename ?? step.localFile?.name ?? "OTA package";
  ctx.onLog("info", `Starting ADB sideload of ${label}...`);
  const forwardProgress = (progress: TransferProgress) => {
    if (!ctx.signal.aborted) {
      ctx.onProgress(progress);
    }
  };
  try {
    await waitWithAbort(adb.sideload(blob, forwardProgress, ctx.signal), ctx.signal);
    assertNotAborted(ctx.signal);
    ctx.onLog("success", "ADB sideload completed.");
  } catch (error) {
    if (!isAbortError(error, ctx.signal) && step.fallbackStep?.artifactUrl.trim()) {
      const reason = formatExecutionError(error, ctx.signal);
      ctx.onLog("warn", `Delta OTA sideload failed (${reason}). Full OTA fallback is available.`);
      ctx.onDeltaFallbackSuggested?.(step, reason);
    }
    throw error;
  } finally {
    ctx.onProgress(null);
    await closeStepSession(ctx, session);
  }
}
