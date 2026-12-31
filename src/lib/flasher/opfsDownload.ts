// SPDX-License-Identifier: Apache-2.0

import { StreamingMd5 } from "./streamingMd5";
import type { TransferProgress } from "./types";

const PROGRESS_THROTTLE_MS = 60;
const OPFS_TEMP_PREFIX = "axion-";
const OPFS_LOCK_PREFIX = "axion-opfs:";
const MAX_SAFE_FILENAME_LENGTH = 80;
const SUFFIX_RADIX = 36;
const SUFFIX_START = 2;
const SUFFIX_END = 10;
const MIN_ELAPSED_SEC = 0.001;
const MS_PER_SECOND = 1000;
const MAX_PROGRESS_PERCENT = 100;
const PERCENT_SCALE = 1000;
const PERCENT_ROUND_DIVISOR = 10;
const CONTENT_LENGTH_RADIX = 10;
const activeOpfsEntries = new Set<string>();

type LockRelease = () => Promise<void>;

export interface DownloadPackageOptions {
  url: string;
  filename: string;
  expectedSize?: number;
  expectedMd5?: string;
  onProgress?: (progress: TransferProgress) => void;
  signal?: AbortSignal;
}

export interface DownloadedPackageResult {
  blob: Blob;
  md5: string;
  cachedInOpfs: boolean;
  cleanup: () => Promise<void>;
}

interface OpfsDirectoryLike {
  keys?: () => AsyncIterable<string>;
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  removeEntry: (name: string) => Promise<void>;
}

interface OpfsSink {
  root: FileSystemDirectoryHandle;
  entryName: string;
  fileHandle: FileSystemFileHandle;
  writable: FileSystemWritableFileStream;
  releaseLock: LockRelease;
}

interface StreamReadContext {
  response: Response;
  sink: OpfsSink | null;
  memoryChunks: Uint8Array<ArrayBuffer>[];
  md5Hasher: StreamingMd5 | null;
  totalBytes: number;
  startedAt: number;
  onProgress?: DownloadPackageOptions["onProgress"];
  signal?: AbortSignal;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Download aborted.", "AbortError");
  }
}

async function getOpfsDirectory(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const getDir = typeof navigator === "undefined" ? undefined : navigator.storage?.getDirectory;
    return typeof getDir === "function" ? await navigator.storage.getDirectory() : null;
  } catch {
    return null;
  }
}

function getWebLocks(): LockManager | null {
  try {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    return typeof locks?.request === "function" ? locks : null;
  } catch {
    return null;
  }
}

async function acquireOpfsLock(entryName: string): Promise<LockRelease> {
  const locks = getWebLocks();
  if (!locks) {
    return async () => undefined;
  }
  let releaseLock!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let onAcquired!: () => void;
  let onAcquireError!: (error: unknown) => void;
  const acquired = new Promise<void>((resolve, reject) => {
    onAcquired = resolve;
    onAcquireError = reject;
  });
  let lockGranted = false;
  let requestPromise: Promise<unknown>;
  try {
    requestPromise = locks.request(
      `${OPFS_LOCK_PREFIX}${entryName}`,
      { mode: "shared" },
      () => {
        lockGranted = true;
        onAcquired();
        return held;
      }
    ).catch((error: unknown) => {
      if (!lockGranted) {
        onAcquireError(error);
      }
    });
  } catch (error: unknown) {
    onAcquireError(error);
    requestPromise = Promise.resolve();
  }
  await acquired;
  return async () => {
    releaseLock();
    await requestPromise;
  };
}

async function removeStaleOpfsEntry(
  root: OpfsDirectoryLike,
  name: string,
  locks: LockManager | null
): Promise<void> {
  if (!locks) {
    await root.removeEntry(name).catch(() => undefined);
    return;
  }
  await locks.request(
    `${OPFS_LOCK_PREFIX}${name}`,
    { mode: "exclusive", ifAvailable: true },
    async (lock) => {
      if (!lock || activeOpfsEntries.has(name)) {
        return;
      }
      await root.removeEntry(name).catch(() => undefined);
    }
  ).catch(() => undefined);
}

async function collectStaleOpfsNames(root: OpfsDirectoryLike): Promise<string[]> {
  const stale: string[] = [];
  const iter = typeof root.keys === "function" ? root.keys() : root.entries?.();
  if (!iter) {
    return stale;
  }
  for await (const entry of iter) {
    const name = typeof entry === "string" ? entry : entry[0];
    if (name.startsWith(OPFS_TEMP_PREFIX) && !activeOpfsEntries.has(name)) {
      stale.push(name);
    }
  }
  return stale;
}

export async function cleanupStaleOpfsTempFiles(): Promise<void> {
  const root: OpfsDirectoryLike | null = await getOpfsDirectory();
  if (!root) {
    return;
  }
  const locks = getWebLocks();
  try {
    for (const name of await collectStaleOpfsNames(root)) {
      await removeStaleOpfsEntry(root, name, locks);
    }
  } catch {
    return;
  }
}

async function openOpfsSink(filename: string): Promise<OpfsSink | null> {
  const root = await getOpfsDirectory();
  if (!root) {
    return null;
  }
  const safeName = filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(-MAX_SAFE_FILENAME_LENGTH);
  const suffix = Math.random().toString(SUFFIX_RADIX).slice(SUFFIX_START, SUFFIX_END);
  const entryName = `${OPFS_TEMP_PREFIX}${Date.now()}-${suffix}-${safeName}`;
  activeOpfsEntries.add(entryName);
  let releaseLock: LockRelease;
  try {
    releaseLock = await acquireOpfsLock(entryName);
  } catch {
    activeOpfsEntries.delete(entryName);
    return null;
  }
  try {
    const fileHandle = await root.getFileHandle(entryName, { create: true });
    if (typeof fileHandle.createWritable !== "function") {
      throw new Error("OPFS createWritable unavailable.");
    }
    return {
      root, entryName, fileHandle,
      writable: await fileHandle.createWritable(), releaseLock,
    };
  } catch {
    await root.removeEntry(entryName).catch(() => undefined);
    activeOpfsEntries.delete(entryName);
    await releaseLock();
    return null;
  }
}

async function cleanupOpfsSink(sink: OpfsSink | null, abortWritable: boolean): Promise<void> {
  if (!sink) {
    return;
  }
  try {
    if (abortWritable) {
      await sink.writable.abort().catch(() => undefined);
    }
    await sink.root.removeEntry(sink.entryName).catch(() => undefined);
  } finally {
    activeOpfsEntries.delete(sink.entryName);
    await sink.releaseLock();
  }
}

function emitProgress(ctx: StreamReadContext, transferredBytes: number, nowMs: number): void {
  if (!ctx.onProgress) {
    return;
  }
  const elapsedSec = Math.max(MIN_ELAPSED_SEC, (nowMs - ctx.startedAt) / MS_PER_SECOND);
  const rawPercent = ctx.totalBytes > 0
    ? Math.round((transferredBytes / ctx.totalBytes) * PERCENT_SCALE) / PERCENT_ROUND_DIVISOR : 0;
  ctx.onProgress({
    phase: "Downloading", transferredBytes, totalBytes: ctx.totalBytes,
    percent: Math.min(MAX_PROGRESS_PERCENT, rawPercent),
    bytesPerSecond: Math.round(transferredBytes / elapsedSec),
  });
}

function toOwnedBytes(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
  const isFull = chunk.buffer instanceof ArrayBuffer &&
    chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength;
  if (isFull) {
    return new Uint8Array(chunk.buffer);
  }
  const copy = new Uint8Array(new ArrayBuffer(chunk.byteLength));
  copy.set(chunk);
  return copy;
}

function resolveContentLength(response: Response): number {
  const enc = response.headers.get("content-encoding") ?? "";
  const encoded = enc.split(",").some((part) => {
    const coding = part.trim().toLowerCase();
    return coding.length > 0 && coding !== "identity";
  });
  const trimmed = encoded ? "" : (response.headers.get("content-length")?.trim() ?? "");
  if (!/^\d+$/.test(trimmed)) {
    return 0;
  }
  const parsed = Number.parseInt(trimmed, CONTENT_LENGTH_RADIX);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

async function writeChunk(ctx: StreamReadContext, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  ctx.md5Hasher?.update(bytes);
  if (ctx.sink) {
    await ctx.sink.writable.write(bytes);
    return;
  }
  ctx.memoryChunks.push(bytes);
}

async function consumeResponseBody(ctx: StreamReadContext): Promise<number> {
  if (!ctx.response.body) {
    assertNotAborted(ctx.signal);
    const bytes = new Uint8Array(await ctx.response.arrayBuffer());
    assertNotAborted(ctx.signal);
    await writeChunk(ctx, bytes);
    assertNotAborted(ctx.signal);
    emitProgress(ctx, bytes.byteLength, performance.now());
    return bytes.byteLength;
  }

  const reader = ctx.response.body.getReader();
  let transferredBytes = 0;
  let lastProgressAt = -1;
  let lastEmittedBytes = -1;
  let streamFinished = false;
  try {
    while (true) {
      assertNotAborted(ctx.signal);
      const { done, value } = await reader.read();
      assertNotAborted(ctx.signal);
      if (done) {
        streamFinished = true;
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const chunkBytes = toOwnedBytes(value);
      await writeChunk(ctx, chunkBytes);
      assertNotAborted(ctx.signal);
      transferredBytes += chunkBytes.byteLength;
      const now = performance.now();
      if (lastProgressAt < 0 || now - lastProgressAt >= PROGRESS_THROTTLE_MS) {
        emitProgress(ctx, transferredBytes, now);
        lastProgressAt = now;
        lastEmittedBytes = transferredBytes;
      }
    }
  } finally {
    if (!streamFinished) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  assertNotAborted(ctx.signal);
  if (transferredBytes !== lastEmittedBytes) {
    emitProgress(ctx, transferredBytes, performance.now());
  }
  return transferredBytes;
}

export async function downloadPackageWithVerify(
  options: DownloadPackageOptions
): Promise<DownloadedPackageResult> {
  const { url, filename, expectedSize, expectedMd5, onProgress, signal } = options;
  const response = await fetch(url, { signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Failed to download ${filename} (HTTP ${response.status}).`);
  }
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => undefined);
    assertNotAborted(signal);
  }
  const headerLength = resolveContentLength(response);
  const safeExpected =
    expectedSize !== undefined && Number.isFinite(expectedSize) && expectedSize > 0
      ? expectedSize : 0;
  const totalBytes = headerLength > 0 ? headerLength : safeExpected;
  const expectedNormalized = expectedMd5?.trim().toLowerCase() ?? "";
  const sink = await openOpfsSink(filename);
  const memoryChunks: Uint8Array<ArrayBuffer>[] = [];
  const md5Hasher = expectedNormalized ? new StreamingMd5() : null;
  let writableOpen = sink !== null;

  try {
    const receivedBytes = await consumeResponseBody({
      response, sink, memoryChunks, md5Hasher,
      totalBytes, startedAt: performance.now(), onProgress, signal,
    });
    assertNotAborted(signal);
    if (headerLength > 0 && receivedBytes < headerLength) {
      throw new Error(`Truncated ${filename}: expected ${headerLength}, got ${receivedBytes}.`);
    }
    const md5 = md5Hasher ? md5Hasher.digestHex() : "";
    if (expectedNormalized && md5 !== expectedNormalized) {
      throw new Error(`MD5 checksum mismatch for ${filename}: ${md5} !== ${expectedNormalized}.`);
    }
    if (sink) {
      await sink.writable.close();
      writableOpen = false;
      assertNotAborted(signal);
      const blob = await sink.fileHandle.getFile();
      assertNotAborted(signal);
      return { blob, md5, cachedInOpfs: true, cleanup: () => cleanupOpfsSink(sink, false) };
    }
    return {
      blob: new Blob(memoryChunks, { type: "application/octet-stream" }), md5,
      cachedInOpfs: false, cleanup: async () => undefined,
    };
  } catch (error) {
    await cleanupOpfsSink(sink, writableOpen);
    throw error;
  }
}
