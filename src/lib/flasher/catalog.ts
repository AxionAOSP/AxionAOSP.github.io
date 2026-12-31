// SPDX-License-Identifier: Apache-2.0
import { enrichFallbackProfileWithCdn, getDeviceFlashProfile } from "./deviceProfiles";
import {
  CDN_BASE_URL, classifyCdnFile, evaluateOtaMatch, parseCdnDirectoryListing,
  parseOfficialDevicesPayload, parseOtaJsonPayload, type CdnFileClassification,
} from "./otaMatch";
import type {
  BuildFlavor, CdnFileEntry, DeviceReleaseBundle, OfficialDeviceSummary, OtaReleaseEntry,
} from "./types";

export { CDN_BASE_URL, classifyCdnFile, evaluateOtaMatch, type CdnFileClassification };
export { formatBytes } from "./formatBytes";
export {
  cleanupStaleOpfsTempFiles, downloadPackageWithVerify,
  type DownloadedPackageResult, type DownloadPackageOptions,
} from "./opfsDownload";

const RAW_GITHUB_BASE_URL = "https://raw.githubusercontent.com";
export const OFFICIAL_DOWNLOADS_URL =
  `${RAW_GITHUB_BASE_URL}/AxionAOSP/official_devices/main/api/downloads.json`;

const MAX_CODENAME_LENGTH = 128;
const MAX_URL_LENGTH = 2048;
const REQUEST_TIMEOUT_MS = 15000;
const CODENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

type CdnListingResult = {
  files: CdnFileEntry[];
  error: string | null;
};

type FetchOkResult<T> = {
  ok: true;
  value: T;
  status: number;
} | {
  ok: false;
  status: number;
};

export const isAbortError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
const cancelBody = (response: Response | null): Promise<void> =>
  response?.body ? response.body.cancel().catch(() => undefined) : Promise.resolve();

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason !== undefined && isAbortError(signal.reason)
      ? signal.reason : new DOMException("Request aborted.", "AbortError");
  }
}
function rethrowIfAborted(error: unknown, signal?: AbortSignal): void {
  if (isAbortError(error)) {
    throw error;
  }
  throwIfAborted(signal);
}
export function parseCodename(raw: string): string | null {
  const trimmed = CONTROL_CHAR_PATTERN.test(raw) ? "" : raw.trim();
  if (!trimmed || trimmed.length > MAX_CODENAME_LENGTH || trimmed.includes("..") ||
    FORBIDDEN_KEYS.has(trimmed.toLowerCase()) || !CODENAME_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}
function validateCodename(codename: string): string {
  const parsed = parseCodename(codename);
  if (!parsed) {
    throw new Error("Invalid device codename.");
  }
  return parsed;
}
function hasOwnArrayField(value: unknown, key: string): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, key) &&
    Array.isArray((value as Record<string, unknown>)[key]);
}
function parseHttpsUrl(rawUrl?: string): URL | null {
  const trimmed = rawUrl && !CONTROL_CHAR_PATTERN.test(rawUrl) ? rawUrl.trim() : "";
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname && !parsed.username &&
      !parsed.password && parsed.href.length <= MAX_URL_LENGTH ? parsed : null;
  } catch {
    return null;
  }
}
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, fallback: Error): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? fallback);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? fallback);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
function linkRequestAbort(
  signal: AbortSignal | undefined, timeoutMs: number, onAbort: () => void
) {
  const ctrl = new AbortController();
  const timeoutError = Object.assign(new Error("Request timed out."), { name: "TimeoutError" });
  let timedOut = false;
  const fire = (reason: unknown, isTimeout: boolean) => {
    timedOut = timedOut || isTimeout;
    onAbort();
    ctrl.abort(reason);
  };
  const onCaller = () => fire(signal?.reason, false);
  signal?.addEventListener("abort", onCaller, { once: true });
  const timer = setTimeout(() => fire(timeoutError, true), timeoutMs);
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCaller);
  };
  return { signal: ctrl.signal, timeoutError, isTimedOut: () => timedOut, cleanup };
}
async function fetchOkResponse<T>(
  url: string, readPayload: (res: Response) => Promise<T>,
  signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS
): Promise<FetchOkResult<T>> {
  throwIfAborted(signal);
  let active: Response | null = null;
  let pending: Promise<Response> | null = null;
  const req = linkRequestAbort(signal, timeoutMs, () => void cancelBody(active));
  try {
    pending = fetch(url, { signal: req.signal });
    active = await raceWithAbort(pending, req.signal, req.timeoutError);
    if (req.signal.aborted) {
      throw req.timeoutError;
    }
    if (!active.ok) {
      await cancelBody(active);
      throwIfAborted(signal);
      return { ok: false, status: active.status };
    }
    const value = await raceWithAbort(readPayload(active), req.signal, req.timeoutError);
    throwIfAborted(signal);
    return { ok: true, value, status: active.status };
  } catch (error) {
    if (!active && pending) {
      void pending.then(cancelBody, () => undefined);
    }
    await cancelBody(active);
    throwIfAborted(signal);
    if (req.isTimedOut()) {
      throw req.timeoutError;
    }
    rethrowIfAborted(error, signal);
    throw error;
  } finally {
    req.cleanup();
  }
}
async function fetchOptionalResource<T>(
  url: string | null, fallback: T, read: (res: Response) => Promise<T>, signal?: AbortSignal
): Promise<T> {
  throwIfAborted(signal);
  try {
    const res = url ? await fetchOkResponse(url, read, signal) : null;
    return res?.ok ? res.value : fallback;
  } catch (error) {
    rethrowIfAborted(error, signal);
    return fallback;
  }
}
function fetchOtaManifest(
  url: string | undefined, codename: string, variant: BuildFlavor, signal?: AbortSignal
): Promise<OtaReleaseEntry[]> {
  return fetchOptionalResource(
    parseHttpsUrl(url)?.href ?? null, [],
    async (res) => parseOtaJsonPayload(await res.json(), codename, variant), signal
  );
}
async function fetchCdnFilesForCodename(
  codename: string, signal?: AbortSignal
): Promise<CdnListingResult> {
  const lower = codename.toLowerCase();
  const candidates = lower !== codename ? [codename, lower] : [codename];
  let lastError: string | null = null;
  let hadEmptySuccess = false;
  for (const candidate of candidates) {
    try {
      const url = `${CDN_BASE_URL}/api/list/${encodeURIComponent(candidate)}`;
      const result = await fetchOkResponse(url, (res) => res.json(), signal);
      if (!result.ok || !hasOwnArrayField(result.value, "files")) {
        lastError = result.ok
          ? `CDN listing returned malformed JSON for ${candidate}.`
          : `CDN listing returned HTTP ${result.status} for ${candidate}.`;
        continue;
      }
      const files = parseCdnDirectoryListing(result.value, candidate);
      if (files.length > 0) {
        return { files, error: null };
      }
      hadEmptySuccess = true;
    } catch (error) {
      rethrowIfAborted(error, signal);
      lastError = error instanceof Error ? error.message : "Failed to query AxionOS CDN.";
    }
  }
  return { files: [], error: hadEmptySuccess ? null : lastError };
}
function collectPartitionImages(files: readonly CdnFileEntry[]): Record<string, CdnFileEntry> {
  const images: Record<string, CdnFileEntry> = {};
  for (const file of files) {
    const part = file.partitionName;
    if (file.type === "partition-image" && part && !FORBIDDEN_KEYS.has(part.toLowerCase()) &&
      !Object.prototype.hasOwnProperty.call(images, part)) {
      images[part] = file;
    }
  }
  return images;
}

export async function fetchOfficialDevices(signal?: AbortSignal): Promise<OfficialDeviceSummary[]> {
  const result = await fetchOkResponse(OFFICIAL_DOWNLOADS_URL, (res) => res.json(), signal);
  if (!result.ok) {
    throw new Error(`Failed to fetch official devices (HTTP ${result.status}).`);
  }
  if (!hasOwnArrayField(result.value, "devices")) {
    throw new Error("Official devices payload is malformed.");
  }
  return parseOfficialDevicesPayload(result.value);
}

export async function fetchDeviceReleaseBundle(
  device: OfficialDeviceSummary, signal?: AbortSignal
): Promise<DeviceReleaseBundle> {
  throwIfAborted(signal);
  const codename = validateCodename(device.codename);
  const [gmsReleases, vanillaReleases, cdnResult] = await Promise.all([
    fetchOtaManifest(device.ota?.gms, codename, "GMS", signal),
    fetchOtaManifest(device.ota?.vanilla, codename, "VANILLA", signal),
    fetchCdnFilesForCodename(codename, signal),
  ]);
  throwIfAborted(signal);
  const files = cdnResult.files;
  const cdnPartitionImages = collectPartitionImages(files);
  return {
    device, gmsReleases, vanillaReleases,
    profile: enrichFallbackProfileWithCdn(getDeviceFlashProfile(codename), cdnPartitionImages),
    cdnFiles: files, cdnError: cdnResult.error,
    cdnSnapshots: files.filter((f) => f.type === "full-ota"),
    cdnDeltaPackages: files.filter((f) => f.type === "delta-ota" || f.type === "dev-delta-ota"),
    cdnFirmwarePackages: files.filter((f) => f.type === "firmware-ota"),
    cdnFastbootPackages: files.filter((f) => f.type === "fastboot-updatepackage"),
    cdnPartitionImages,
  };
}
