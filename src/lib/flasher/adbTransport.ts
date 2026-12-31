// SPDX-License-Identifier: Apache-2.0
import { signAdbToken, type AdbKeyPair } from "./adbCrypto";
import {
  createAdbReadBuffer, readAdbFrame, readAdbStreamPacket, writeAdbFrame,
  type AdbFrameIoTarget, type AdbReadBuffer,
} from "./adbFrameIo";
import {
  ADB_DEFAULT_MAX_DATA, ADB_MIN_MAX_DATA, MAX_HANDSHAKE_PACKETS, MAX_IGNORED_PACKETS,
  MAX_SHELL_BYTES, countEmptyWrite, createEmptySession, loadOrCreateAdbKeyPair,
  type AdbSessionState, type AdbStreamHandle,
} from "./adbHelpers";
import { runAdbSideload, type AdbSideloadStreamIo } from "./adbSideload";
import {
  ADB_AUTH_TYPE, ADB_COMMAND, ADB_MAX_DATA, ADB_USB_FILTER, ADB_VERSION,
  parseAdbBanner,
} from "./adbProtocol";
import { buildLiveDeviceInfoFromProps, parseGetpropOutput } from "./adbProps";
import type { AdbPacket, LiveDeviceInfo, LogEntry, RebootTarget, TransferProgress } from "./types";
import {
  EMPTY_BYTES, assertNotAborted, createAbortError, findBulkInterface, isExpectedDisconnectError,
  openAndClaimInterface, releaseAndCloseDevice, type BulkInterfaceInfo,
} from "./usbDevice";

export { loadOrCreateAdbKeyPair, type AdbStreamHandle };
export type AdbProgressCallback = (progress: TransferProgress) => void;
type AdbAuthPromptCallback = () => void;

interface SendCommandArgs {
  command: number;
  arg0: number;
  arg1: number;
  epoch: number;
  signal?: AbortSignal;
  data?: Uint8Array<ArrayBuffer>;
}

export interface AdbTimeoutScheduler {
  schedule(ms: number, onTimeout: () => void): () => void;
}

export interface AdbClientOptions {
  handshakeTimeoutMs?: number;
  authPromptTimeoutMs?: number;
  probeTimeoutMs?: number;
  scheduler?: AdbTimeoutScheduler;
}

const MAX_AUTH_ATTEMPTS = 4;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_AUTH_PROMPT_TIMEOUT_MS = 45_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const AUTH_TIMEOUT_MESSAGE =
  "Tap Allow on your phone for USB debugging, then select Check device.";
const HANDSHAKE_TIMEOUT_MESSAGE =
  "Phone did not respond over ADB. Replug the cable and try again.";
const AUTH_REJECTED_MESSAGE = "USB debugging was denied on your phone.";
const PROBE_TIMEOUT_MESSAGE = "Could not read phone info over ADB. Try again.";
const REFUSED_STREAM_PREFIX = "ADB device refused stream ";
const textEncoder = new TextEncoder();
const ADB_BANNER_BYTES = textEncoder.encode(
  "host::features=shell_v2,cmd,stat_v2,ls_v2,fixed_push_mkdir,apex,abb," +
    "fixed_push_symlink_timestamp,abb_exec,remount_shell,track_app,sendrecv_v2," +
    "sendrecv_v2_brotli,sendrecv_v2_lz4,sendrecv_v2_zstd,sendrecv_v2_dry_run_send\0",
);

const DEFAULT_TIMEOUT_SCHEDULER: AdbTimeoutScheduler = {
  schedule(ms, onTimeout) {
    const timer = setTimeout(onTimeout, ms);
    return () => clearTimeout(timer);
  },
};

async function runWithTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>, timeoutMs: number, timeoutMessage: string,
  parentSignal?: AbortSignal, scheduler: AdbTimeoutScheduler = DEFAULT_TIMEOUT_SCHEDULER,
): Promise<T> {
  assertNotAborted(parentSignal);
  const controller = new AbortController();
  let cancelTimer: () => void = () => undefined;
  let onParentAbort: () => void = () => undefined;
  const guardPromise = new Promise<never>((resolve, reject) => {
    void resolve;
    onParentAbort = () => (controller.abort(), reject(createAbortError()));
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      cancelTimer = scheduler.schedule(timeoutMs, () => {
        controller.abort();
        reject(new Error(timeoutMessage));
      });
    }
  });
  void guardPromise.catch(() => undefined);
  try {
    const workPromise = operation(controller.signal);
    void workPromise.catch(() => undefined);
    return await Promise.race([workPromise, guardPromise]);
  } finally {
    cancelTimer();
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export class AdbWebUsbClient {
  private session: AdbSessionState = createEmptySession();
  private readBuffer: AdbReadBuffer = createAdbReadBuffer();
  private closePromise: Promise<void> | null = null;
  private connectPromise: Promise<void> | null = null;
  private sessionEpoch = 0;
  private nextLocalId = 1;

  constructor(
    private readonly usbDevice: USBDevice,
    private readonly onLog?: (level: LogEntry["level"], message: string) => void,
    private readonly onAuthPrompt?: AdbAuthPromptCallback,
    private readonly options?: AdbClientOptions,
  ) {}

  private assertActiveEpoch(epoch: number): void {
    if (this.sessionEpoch === epoch) return;
    throw new Error("Phone disconnected.");
  }

  private createFrameTarget(
    iface: BulkInterfaceInfo, maxData: number, epoch = this.sessionEpoch,
    readBuffer = this.readBuffer,
  ): AdbFrameIoTarget {
    const markCorrupted = () => {
      if (this.sessionEpoch === epoch && this.session.iface === iface) {
        this.session.corrupted = true;
      }
    };
    return { iface, maxData, markCorrupted, readBuffer };
  }

  async connect(signal?: AbortSignal): Promise<void> {
    assertNotAborted(signal);
    if (this.connectPromise) return this.connectPromise;
    if (this.session.iface && !this.session.corrupted && !this.closePromise) return;
    const match = findBulkInterface(this.usbDevice, ADB_USB_FILTER);
    if (!match) throw new Error("Phone is not in ADB mode.");
    const priorClose = this.session.corrupted || this.closePromise ? this.close() : null;
    const epoch = (this.sessionEpoch += 1);
    const pending = this.openSession(match, epoch, priorClose, signal).finally(() => {
      if (this.connectPromise === pending) this.connectPromise = null;
    });
    return (this.connectPromise = pending);
  }

  private async openSession(
    match: BulkInterfaceInfo, epoch: number, priorClose: Promise<void> | null, signal?: AbortSignal,
  ): Promise<void> {
    if (priorClose) {
      await priorClose;
      assertNotAborted(signal);
      this.assertActiveEpoch(epoch);
    }
    await openAndClaimInterface(this.usbDevice, match, { signal });
    const readBuffer = createAdbReadBuffer();
    try {
      assertNotAborted(signal);
      this.assertActiveEpoch(epoch);
      this.session.pendingIface = match;
      const { maxData, banner } = await this.performHandshake(match, epoch, readBuffer, signal);
      assertNotAborted(signal);
      this.assertActiveEpoch(epoch);
      this.readBuffer = readBuffer;
      this.session = { iface: match, pendingIface: null, corrupted: false, maxData, banner };
    } catch (error) {
      if (this.session.pendingIface === match) this.session.pendingIface = null;
      await releaseAndCloseDevice(this.usbDevice, match.interfaceNumber);
      throw error;
    }
  }

  private requireInterface(): BulkInterfaceInfo {
    if (this.session.corrupted) {
      throw new Error("Phone connection lost. Replug the cable and try again.");
    }
    if (!this.session.iface) throw new Error("Phone is not connected.");
    return this.session.iface;
  }

  async sendPacket(packet: AdbPacket, signal?: AbortSignal): Promise<void> {
    const target = this.createFrameTarget(this.requireInterface(), this.session.maxData);
    await writeAdbFrame(this.usbDevice, target, packet, signal);
  }

  private sendCommand(args: SendCommandArgs): Promise<void> {
    const { command, arg0, arg1, epoch, signal, data = EMPTY_BYTES } = args;
    this.assertActiveEpoch(epoch);
    const target = this.createFrameTarget(this.requireInterface(), this.session.maxData, epoch);
    return writeAdbFrame(this.usbDevice, target, { command, arg0, arg1, data }, signal);
  }

  private async closeStreamQuietly(localId: number, remoteId: number, epoch: number) {
    if (this.sessionEpoch !== epoch || this.session.corrupted || !this.session.iface) return;
    await this.sendCommand({ command: ADB_COMMAND.CLSE, arg0: localId, arg1: remoteId, epoch })
      .catch(() => undefined);
  }

  async readPacket(signal?: AbortSignal): Promise<AdbPacket> {
    const target = this.createFrameTarget(this.requireInterface(), ADB_MAX_DATA);
    return readAdbFrame(this.usbDevice, target, signal);
  }

  private readStreamPacket(localId: number, remoteId: number, epoch: number, signal?: AbortSignal) {
    this.assertActiveEpoch(epoch);
    const target = this.createFrameTarget(this.requireInterface(), ADB_MAX_DATA, epoch);
    const options = { localId, remoteId, maxIgnored: MAX_IGNORED_PACKETS, signal };
    return readAdbStreamPacket(this.usbDevice, target, options);
  }

  private parseCnxnResponse(packet: AdbPacket) {
    if (packet.arg1 < ADB_MIN_MAX_DATA) {
      throw new Error(`ADB peer maxdata ${packet.arg1} is below minimum ${ADB_MIN_MAX_DATA}.`);
    }
    return { banner: parseAdbBanner(packet.data), maxData: Math.min(ADB_MAX_DATA, packet.arg1) };
  }

  private async respondToAuthToken(
    target: AdbFrameIoTarget, epoch: number, token: Uint8Array<ArrayBuffer>,
    attempt: number, signal?: AbortSignal,
  ): Promise<boolean> {
    const handshakeMs = this.options?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const scheduler = this.options?.scheduler ?? DEFAULT_TIMEOUT_SCHEDULER;
    const keyPair = await loadOrCreateAdbKeyPair();
    assertNotAborted(signal);
    this.assertActiveEpoch(epoch);
    return runWithTimeout(
      (s) => this.sendAuthResponse(target, keyPair, token, attempt, s),
      handshakeMs, HANDSHAKE_TIMEOUT_MESSAGE, signal, scheduler,
    );
  }

  private async performHandshake(
    iface: BulkInterfaceInfo, epoch: number, readBuffer: AdbReadBuffer, signal?: AbortSignal,
  ) {
    const writeTarget = this.createFrameTarget(iface, ADB_DEFAULT_MAX_DATA, epoch, readBuffer);
    const readTarget = this.createFrameTarget(iface, ADB_MAX_DATA, epoch, readBuffer);
    const handshakeMs = this.options?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const authPromptMs = this.options?.authPromptTimeoutMs ?? DEFAULT_AUTH_PROMPT_TIMEOUT_MS;
    const scheduler = this.options?.scheduler ?? DEFAULT_TIMEOUT_SCHEDULER;
    const cnxn: AdbPacket = {
      command: ADB_COMMAND.CNXN, arg0: ADB_VERSION, arg1: ADB_MAX_DATA, data: ADB_BANNER_BYTES,
    };
    await runWithTimeout(
      (s) => writeAdbFrame(this.usbDevice, writeTarget, cnxn, s),
      handshakeMs, HANDSHAKE_TIMEOUT_MESSAGE, signal, scheduler,
    );
    let [authAttempts, sentPublicKey] = [0, false];
    for (let count = 0; count < MAX_HANDSHAKE_PACKETS; count += 1) {
      this.assertActiveEpoch(epoch);
      const waitMs = sentPublicKey ? authPromptMs : handshakeMs;
      const waitMsg = sentPublicKey ? AUTH_TIMEOUT_MESSAGE : HANDSHAKE_TIMEOUT_MESSAGE;
      const packet = await runWithTimeout(
        (s) => readAdbFrame(this.usbDevice, readTarget, s), waitMs, waitMsg, signal, scheduler,
      );
      this.assertActiveEpoch(epoch);
      if (packet.command === ADB_COMMAND.CNXN) return this.parseCnxnResponse(packet);
      if (packet.command !== ADB_COMMAND.AUTH) continue;
      if (packet.arg0 !== ADB_AUTH_TYPE.TOKEN) {
        throw new Error(`Unsupported ADB AUTH type: ${packet.arg0}.`);
      }
      if ((authAttempts += 1) > MAX_AUTH_ATTEMPTS) throw new Error(AUTH_REJECTED_MESSAGE);
      if (sentPublicKey) continue;
      sentPublicKey = await this.respondToAuthToken(
        writeTarget, epoch, packet.data, authAttempts, signal,
      );
    }
    throw new Error(HANDSHAKE_TIMEOUT_MESSAGE);
  }

  private async sendAuthResponse(
    target: AdbFrameIoTarget, keyPair: AdbKeyPair, token: Uint8Array<ArrayBuffer>,
    attempt: number, signal?: AbortSignal,
  ): Promise<boolean> {
    const sendPublicKey = attempt > 1;
    if (sendPublicKey) {
      this.onAuthPrompt?.();
      this.onLog?.("info", "Confirm the USB debugging prompt on your Android device...");
    }
    const arg0 = sendPublicKey ? ADB_AUTH_TYPE.RSAPUBLICKEY : ADB_AUTH_TYPE.SIGNATURE;
    const data = sendPublicKey
      ? keyPair.publicKeyPayload : signAdbToken(keyPair.privateKeyPem, token);
    const packet: AdbPacket = { command: ADB_COMMAND.AUTH, arg0, arg1: 0, data };
    await writeAdbFrame(this.usbDevice, target, packet, signal);
    return sendPublicKey;
  }

  openStream(destination: string, signal?: AbortSignal): Promise<AdbStreamHandle> {
    this.requireInterface();
    return this.openStreamInEpoch(destination, this.sessionEpoch, signal);
  }

  private async openStreamInEpoch(destination: string, epoch: number, signal?: AbortSignal) {
    this.assertActiveEpoch(epoch);
    const localId = this.nextLocalId++;
    const payload = textEncoder.encode(`${destination}\0`);
    await this.sendCommand({
      command: ADB_COMMAND.OPEN, arg0: localId, arg1: 0, epoch, signal, data: payload,
    });
    const res = await this.readStreamPacket(localId, 0, epoch, signal);
    this.assertActiveEpoch(epoch);
    if (res.command === ADB_COMMAND.OKAY && res.arg0 !== 0) return { localId, remoteId: res.arg0 };
    if (res.command === ADB_COMMAND.CLSE) {
      throw new Error(`${REFUSED_STREAM_PREFIX}"${destination}".`);
    }
    throw new Error(`ADB device failed to open stream "${destination}".`);
  }

  private async readStreamText(destination: string, signal?: AbortSignal, expectedEpoch?: number) {
    const epoch = expectedEpoch ?? this.sessionEpoch;
    this.assertActiveEpoch(epoch);
    this.requireInterface();
    const { localId, remoteId } = await this.openStreamInEpoch(destination, epoch, signal);
    const decoder = new TextDecoder();
    let output = "";
    let [totalBytes, emptyWrites, ignoredOkay] = [0, 0, 0];
    try {
      while (true) {
        const packet = await this.readStreamPacket(localId, remoteId, epoch, signal);
        this.assertActiveEpoch(epoch);
        if (packet.command === ADB_COMMAND.CLSE) return output + decoder.decode();
        if (packet.command === ADB_COMMAND.OKAY && ++ignoredOkay <= MAX_IGNORED_PACKETS) continue;
        if (packet.command === ADB_COMMAND.OKAY) {
          throw new Error("ADB stream received too many unexpected OKAY packets.");
        }
        if (packet.command !== ADB_COMMAND.WRTE) {
          throw new Error(`Unexpected ADB stream command: 0x${packet.command.toString(16)}.`);
        }
        emptyWrites = countEmptyWrite(emptyWrites, packet.data.byteLength);
        totalBytes += packet.data.byteLength;
        if (totalBytes > MAX_SHELL_BYTES) {
          throw new Error("ADB stream output exceeded maximum buffer size.");
        }
        output += decoder.decode(packet.data, { stream: true });
        await this.sendCommand({
          command: ADB_COMMAND.OKAY, arg0: localId, arg1: remoteId, epoch, signal,
        });
      }
    } catch (error) {
      await this.closeStreamQuietly(localId, remoteId, epoch);
      throw error;
    }
  }

  shell(command: string, signal?: AbortSignal): Promise<string> {
    return this.readStreamText(`shell:${command}`, signal);
  }

  async probeDevice(signal?: AbortSignal): Promise<LiveDeviceInfo> {
    assertNotAborted(signal);
    this.requireInterface();
    const epoch = this.sessionEpoch;
    const { mode, serial } = this.session.banner;
    let props = this.session.banner.properties;
    if (mode !== "adb-sideload") {
      const probeMs = this.options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
      const scheduler = this.options?.scheduler ?? DEFAULT_TIMEOUT_SCHEDULER;
      try {
        const output = await runWithTimeout(
          (s) => this.shell("getprop", s), probeMs, PROBE_TIMEOUT_MESSAGE, signal, scheduler,
        );
        props = { ...props, ...parseGetpropOutput(output) };
      } catch (error) {
        const refused = error instanceof Error && error.message.startsWith(REFUSED_STREAM_PREFIX);
        if (mode !== "adb-recovery" || !refused) {
          const isAbort = (error instanceof DOMException || error instanceof Error) &&
            error.name === "AbortError";
          const timedOut = error instanceof Error && error.message === PROBE_TIMEOUT_MESSAGE;
          if (this.sessionEpoch === epoch && (signal?.aborted || isAbort || timedOut)) {
            this.session.corrupted = true;
          }
          throw error;
        }
      }
    }
    return buildLiveDeviceInfoFromProps(mode, serial || this.usbDevice.serialNumber || "", props);
  }

  async reboot(target: RebootTarget = "system"): Promise<void> {
    this.requireInterface();
    const epoch = this.sessionEpoch;
    const destination = target === "system" ? "reboot:" : `reboot:${target}`;
    let message = "";
    try {
      message = (await this.readStreamText(destination, undefined, epoch)).trim();
    } catch (error) {
      this.assertActiveEpoch(epoch);
      if (!isExpectedDisconnectError(error)) throw error;
      await this.close();
      return;
    }
    this.assertActiveEpoch(epoch);
    if (message.length > 0) throw new Error(`ADB reboot failed: ${message}`);
    await this.close();
  }

  async sideload(blob: Blob, onProgress?: AdbProgressCallback, signal?: AbortSignal) {
    this.requireInterface();
    const epoch = this.sessionEpoch;
    const io: AdbSideloadStreamIo = {
      maxData: this.session.maxData,
      openStream: (d, s) => this.openStreamInEpoch(d, epoch, s),
      readStreamPacket: (l, r, s) => this.readStreamPacket(l, r, epoch, s),
      sendCommand: (command, arg0, arg1, signal, data) =>
        this.sendCommand({ command, arg0, arg1, epoch, signal, data }),
      closeStreamQuietly: (l, r) => this.closeStreamQuietly(l, r, epoch),
    };
    await runAdbSideload(io, blob, onProgress, signal);
  }

  close(): Promise<void> {
    this.sessionEpoch += 1;
    const ifaceNum = (this.session.iface ?? this.session.pendingIface)?.interfaceNumber ?? null;
    const { connectPromise: inFlight, closePromise: prev } = this;
    this.session = createEmptySession();
    this.readBuffer = createAdbReadBuffer();
    this.connectPromise = null;
    if (prev && !inFlight && ifaceNum === null) return prev;
    const release = (n: number | null) => releaseAndCloseDevice(this.usbDevice, n);
    const pending = Promise.resolve(prev).catch(() => undefined)
      .then(() => (ifaceNum !== null ? release(ifaceNum) : undefined))
      .then(() => Promise.resolve(inFlight).catch(() => undefined))
      .then(() => (ifaceNum === null ? release(null) : undefined))
      .finally(() => { if (this.closePromise === pending) this.closePromise = null; });
    return (this.closePromise = pending);
  }
}
