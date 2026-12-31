// SPDX-License-Identifier: Apache-2.0

import {
  FastbootCommandError,
  PROBE_VARS,
  buildLiveDeviceInfo,
  collectUploadChunks,
  getUnsparseSize,
  parseFlashPartitionName,
  readSparsePrefix,
  requireArg,
  resolveMaxDownloadSize,
  resolveSuperName,
  sanitizeText,
  stripPartitionQualifiers,
  type FastbootTransferOptions,
  type LogCallback,
  type ProgressCallback,
} from "./fastbootHelpers";
import {
  FASTBOOT_USB_FILTER,
  formatDownloadCommand,
  isSparseImage,
  resolvePartitionTargets,
} from "./fastbootProtocol";
import { parseVarBool } from "./fastbootTopology";
import {
  executeFastbootCommand,
  readFastbootResponse,
  runFastbootWire,
  streamFastbootBlob,
  type FastbootWireTarget,
} from "./fastbootWireIo";
import type { FastbootResponse, LiveDeviceInfo, SlotFlashPolicy } from "./types";
import {
  assertNotAborted,
  createAbortError,
  findBulkInterface,
  isExpectedDisconnectError,
  openAndClaimInterface,
  releaseAndCloseDevice,
  type BulkInterfaceInfo,
} from "./usbDevice";

export { FastbootCommandError, stripPartitionQualifiers };
export type { FastbootTransferOptions, LogCallback, ProgressCallback };

interface FlashPartitionTarget {
  targetName: string;
  base: string;
}

function createChunkProgress(
  onProgress: ProgressCallback | undefined,
  phase: string,
  offsetBytes: number,
  totalBytes: number,
): ProgressCallback | undefined {
  if (!onProgress) {
    return undefined;
  }
  return (event) => {
    const transferredBytes = Math.min(totalBytes, offsetBytes + event.transferredBytes);
    const percent = totalBytes > 0
      ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
      : 100;
    onProgress({ ...event, phase, transferredBytes, totalBytes, percent });
  };
}

export class FastbootWebUsbClient {
  private iface: BulkInterfaceInfo | null = null;
  private closePromise: Promise<void> | null = null;
  private connectPromise: Promise<void> | null = null;
  private sessionEpoch = 0;
  private lockedEpoch: number | null = null;
  private corrupted = false;

  constructor(private readonly usbDevice: USBDevice, private readonly onLog?: LogCallback) {}

  connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    if (this.iface && this.usbDevice.opened && !this.corrupted && !this.closePromise) {
      return Promise.resolve();
    }
    if (!this.usbDevice.opened) {
      this.iface = null;
    }
    const match = findBulkInterface(this.usbDevice, FASTBOOT_USB_FILTER);
    if (!match) {
      return Promise.reject(new Error("USB device does not expose a Fastboot interface."));
    }
    const priorClose = this.corrupted ? this.close() : this.closePromise;
    const epoch = ++this.sessionEpoch;
    const pending = (async () => {
      await priorClose?.catch(() => undefined);
      assertNotAborted(signal);
      if (this.sessionEpoch === epoch) {
        this.iface = null;
        await openAndClaimInterface(this.usbDevice, match, { signal });
        if (this.sessionEpoch === epoch && !signal?.aborted) {
          this.iface = match;
          this.corrupted = false;
          return;
        }
        await releaseAndCloseDevice(this.usbDevice, match.interfaceNumber);
        assertNotAborted(signal);
      }
      throw new Error("Fastboot USB session closed during connect.");
    })().finally(() => {
      if (this.connectPromise === pending) {
        this.connectPromise = null;
      }
    });
    this.connectPromise = pending;
    return pending;
  }

  private requireInterface(): BulkInterfaceInfo {
    if (this.corrupted || !this.iface || !this.usbDevice.opened) {
      const reason = this.corrupted ? "desynchronized; reconnect required" : "not connected";
      throw new Error(`Fastboot USB session is ${reason}.`);
    }
    return this.iface;
  }

  private createTarget(): FastbootWireTarget {
    const iface = this.requireInterface();
    const epoch = this.sessionEpoch;
    return {
      iface,
      onLog: this.onLog,
      assertActive: () => {
        if (this.sessionEpoch !== epoch || this.iface !== iface) {
          throw new Error("Fastboot USB session is no longer active.");
        }
        if (!this.usbDevice.opened) {
          throw new DOMException("Fastboot USB device disconnected.", "NetworkError");
        }
      },
      markPoisoned: () => {
        if (this.sessionEpoch === epoch && this.iface === iface) {
          this.corrupted = true;
        }
      },
    };
  }

  private async withSessionLock<T>(action: () => Promise<T>): Promise<T> {
    this.requireInterface();
    const epoch = this.sessionEpoch;
    if (this.lockedEpoch === epoch) {
      throw new Error("Fastboot USB session is busy with another operation.");
    }
    this.lockedEpoch = epoch;
    try {
      return await action();
    } finally {
      if (this.lockedEpoch === epoch) {
        this.lockedEpoch = null;
      }
    }
  }

  private runCommandUnlocked(
    command: string,
    onInfo?: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<FastbootResponse> {
    return executeFastbootCommand({
      device: this.usbDevice,
      target: this.createTarget(),
      command,
      expectData: false,
      onInfo,
      signal,
    });
  }

  async runCommand(
    command: string,
    onInfo?: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<FastbootResponse> {
    return this.withSessionLock(() => this.runCommandUnlocked(command, onInfo, signal));
  }

  private async getVarUnlocked(name: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const response = await this.runCommandUnlocked(`getvar:${name}`, undefined, signal);
      return sanitizeText(response.payload) || null;
    } catch (error) {
      if (error instanceof FastbootCommandError) {
        return null;
      }
      throw error;
    }
  }

  async getVar(name: string, signal?: AbortSignal): Promise<string | null> {
    const cleanName = requireArg(name, "variable name");
    return this.withSessionLock(() => this.getVarUnlocked(cleanName, signal));
  }

  async probeDevice(signal?: AbortSignal): Promise<LiveDeviceInfo> {
    return this.withSessionLock(async () => {
      const vars: Record<string, string> = {};
      const keys: string[] = [...PROBE_VARS];
      for (const key of keys) {
        const value = await this.getVarUnlocked(key, signal);
        if (value !== null) {
          vars[key] = value;
        }
        if (key === "super-partition-name" && value) {
          const superName = resolveSuperName(value);
          if (superName.toLowerCase() !== "super") {
            keys.push(`partition-size:${superName}`, `partition-type:${superName}`);
          }
        }
      }
      return buildLiveDeviceInfo(this.usbDevice, vars);
    });
  }

  private async downloadBlobUnlocked(
    blob: Blob,
    onProgress?: ProgressCallback,
    signal?: AbortSignal,
    phase = "Sending image",
  ): Promise<void> {
    const target = this.createTarget();
    if (blob.size === 0) {
      throw new Error("Cannot download an empty image blob.");
    }
    const command = formatDownloadCommand(blob.size);
    const response = await executeFastbootCommand({
      device: this.usbDevice,
      target,
      command,
      expectData: true,
      signal,
    });
    await runFastbootWire(target, async () => {
      if (response.dataLength !== blob.size) {
        throw new Error(`DATA length mismatch: expected ${blob.size}, got ${response.dataLength}.`);
      }
      await streamFastbootBlob({
        device: this.usbDevice,
        target,
        blob,
        totalBytes: blob.size,
        phase,
        onProgress,
        signal,
      });
      await readFastbootResponse(this.usbDevice, target, { command, expectData: false, signal });
    });
  }

  async downloadBlob(
    blob: Blob,
    onProgress?: ProgressCallback,
    signal?: AbortSignal,
    phase = "Sending image",
  ): Promise<void> {
    assertNotAborted(signal);
    await this.withSessionLock(() => this.downloadBlobUnlocked(blob, onProgress, signal, phase));
  }

  private async resizeLogicalPartitionUnlocked(
    target: string,
    byteLength: number,
    signal?: AbortSignal,
  ): Promise<void> {
    this.onLog?.("info", `Resizing logical partition "${target}" to ${byteLength} bytes...`);
    await this.runCommandUnlocked(
      `resize-logical-partition:${target}:${byteLength}`,
      undefined,
      signal,
    );
  }

  async resizeLogicalPartition(
    target: string,
    byteLength: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const cleanTarget = requireArg(target, "partition name", true);
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new RangeError(`Invalid logical partition size for "${cleanTarget}": ${byteLength}`);
    }
    await this.withSessionLock(() =>
      this.resizeLogicalPartitionUnlocked(cleanTarget, byteLength, signal),
    );
  }

  private async uploadTargetChunks(
    target: string,
    chunks: Blob[],
    totalBytes: number,
    options?: FastbootTransferOptions,
  ): Promise<void> {
    let completedBytes = 0;
    for (const [index, chunk] of chunks.entries()) {
      const phase = chunks.length > 1
        ? `Sending ${target} (${index + 1}/${chunks.length})`
        : `Sending ${target}`;
      const onProgress = createChunkProgress(
        options?.onProgress,
        phase,
        completedBytes,
        totalBytes,
      );
      this.onLog?.("info", `Sending "${target}" chunk ${index + 1} (${chunk.size}B)...`);
      await this.downloadBlobUnlocked(chunk, onProgress, options?.signal, phase);
      await this.runCommandUnlocked(`flash:${target}`, undefined, options?.signal);
      completedBytes += chunk.size;
    }
    this.onLog?.("success", `Flashed "${target}".`);
  }

  private async flashPartitionUnlocked(
    parsed: FlashPartitionTarget,
    blob: Blob,
    slotPolicy: SlotFlashPolicy,
    info: LiveDeviceInfo,
    options?: FastbootTransferOptions,
  ): Promise<void> {
    const { targetName, base } = parsed;
    const hasSlot = parseVarBool(await this.getVarUnlocked(`has-slot:${base}`, options?.signal));
    if (slotPolicy === "all" && targetName === base && hasSlot === null) {
      throw new Error(`Cannot flash all slots for "${base}": slot support is not confirmed.`);
    }
    const targets = resolvePartitionTargets(targetName, slotPolicy, {
      slotCount: info.slotCount,
      currentSlot: info.currentSlot,
      hasSlot: hasSlot === true,
    });
    const maxLimit = resolveMaxDownloadSize(info.maxDownloadSize);
    let unsparseSize: number | null = null;
    let uploadChunks: Blob[] | null = null;
    let totalBytes = 0;
    for (const target of targets) {
      const isLogical = parseVarBool(
        await this.getVarUnlocked(`is-logical:${target}`, options?.signal),
      );
      if (isLogical === true && !info.isUserspace) {
        throw new Error(`Logical partition requires userspace fastbootd mode ("${target}").`);
      }
      if (!uploadChunks) {
        uploadChunks = await collectUploadChunks(blob, maxLimit, options?.signal);
        totalBytes = uploadChunks.reduce((sum, chunk) => sum + chunk.size, 0);
      }
      if (isLogical === true) {
        unsparseSize ??= await getUnsparseSize(blob, maxLimit);
        await this.resizeLogicalPartitionUnlocked(target, unsparseSize, options?.signal);
      }
      await this.uploadTargetChunks(target, uploadChunks, totalBytes, options);
    }
  }

  async flashPartition(
    partition: string,
    blob: Blob,
    slotPolicy: SlotFlashPolicy,
    info: LiveDeviceInfo,
    options?: FastbootTransferOptions,
  ): Promise<void> {
    assertNotAborted(options?.signal);
    const parsed = parseFlashPartitionName(partition);
    if (blob.size === 0) {
      throw new Error(`Cannot flash empty image to "${partition}".`);
    }
    await this.withSessionLock(() =>
      this.flashPartitionUnlocked(parsed, blob, slotPolicy, info, options),
    );
  }

  private async updateSuperUnlocked(
    blob: Blob,
    target: string,
    wipe: boolean,
    options?: FastbootTransferOptions,
  ): Promise<void> {
    const header = await readSparsePrefix(blob);
    if (blob.size === 0 || (header && isSparseImage(header))) {
      const imageType = blob.size === 0 ? "an empty" : "a sparse";
      throw new Error(`Cannot update "${target}" with ${imageType} image.`);
    }
    await this.downloadBlobUnlocked(
      blob,
      options?.onProgress,
      options?.signal,
      `Sending ${target} layout`,
    );
    const command = wipe ? `update-super:${target}:wipe` : `update-super:${target}`;
    await this.runCommandUnlocked(command, undefined, options?.signal);
    this.onLog?.("success", `${wipe ? "Updated and wiped" : "Updated"} "${target}".`);
  }

  async updateSuper(
    blob: Blob,
    name = "super",
    wipe = false,
    options?: FastbootTransferOptions,
  ): Promise<void> {
    assertNotAborted(options?.signal);
    const target = requireArg(name, "super partition name", true);
    await this.withSessionLock(() => this.updateSuperUnlocked(blob, target, wipe, options));
  }

  wipeSuper(blob: Blob, name = "super", options?: FastbootTransferOptions): Promise<void> {
    return this.updateSuper(blob, name, true, options);
  }

  async erasePartition(partition: string, signal?: AbortSignal): Promise<void> {
    const target = requireArg(partition, "partition name", true);
    await this.runCommand(`erase:${target}`, undefined, signal);
    this.onLog?.("info", `Erased "${target}".`);
  }

  async cancelSnapshotUpdate(signal?: AbortSignal): Promise<void> {
    await this.runCommand("snapshot-update:cancel", undefined, signal);
    this.onLog?.("success", "Cancelled pending Virtual A/B snapshot update.");
  }

  async setActiveSlot(slot: "a" | "b", signal?: AbortSignal): Promise<void> {
    await this.runCommand(`set_active:${slot}`, undefined, signal);
    this.onLog?.("info", `Set active slot to "${slot}".`);
  }

  oem(
    subcommand: string,
    onInfo?: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<FastbootResponse> {
    return this.runCommand(`oem ${requireArg(subcommand, "OEM subcommand")}`, onInfo, signal);
  }

  async reboot(
    target: "bootloader" | "fastboot" | "recovery" | "system" = "system",
    signal?: AbortSignal,
  ): Promise<void> {
    const command = target === "system" ? "reboot" : `reboot-${target}`;
    const epoch = this.sessionEpoch;
    try {
      await this.runCommand(command, undefined, signal);
    } catch (error) {
      const name = error instanceof Error || error instanceof DOMException ? error.name : "";
      const unexpected = error instanceof FastbootCommandError || name === "AbortError"
        || this.sessionEpoch !== epoch || !isExpectedDisconnectError(error);
      if (unexpected) {
        throw error;
      }
    }
    if (this.sessionEpoch === epoch) {
      await this.close();
    }
  }

  close(): Promise<void> {
    this.sessionEpoch += 1;
    this.corrupted = false;
    if (this.closePromise && !this.connectPromise && !this.iface) {
      return this.closePromise;
    }
    const ifaceNumber = this.iface?.interfaceNumber ?? null;
    const priorTasks = [this.closePromise, this.connectPromise];
    this.iface = null;
    this.connectPromise = null;
    const closing = Promise.allSettled(priorTasks)
      .then(() => releaseAndCloseDevice(this.usbDevice, ifaceNumber))
      .finally(() => {
        if (this.closePromise === closing) {
          this.closePromise = null;
        }
      });
    this.closePromise = closing;
    return closing;
  }
}
