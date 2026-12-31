// SPDX-License-Identifier: Apache-2.0

import type { OtaReleaseEntry } from "./types";

export interface UrlValidationResult {
  url?: string;
  error?: string;
}

export interface OtaFetchResult {
  release?: OtaReleaseEntry;
  error?: string;
}

const MAX_TEXT_LENGTH = 2048;
const MAX_FILE_LENGTH = 512;
const MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_TIMEOUT_MS = 15_000;

const PARTITION_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_FILE_RE = /[\\/?#]|\.\.|%(?:2e|2f|5c)/i;

const HTTPS_ONLY_ERROR = "Only HTTPS URLs are supported.";
const INVALID_URL_ERROR =
  "Enter a valid HTTPS URL (for example, https://example.org/release.json).";
const EMPTY_URL_ERROR = "Enter a valid HTTPS release JSON URL.";
const CREDENTIALS_ERROR = "URL cannot include credentials.";
const SIZE_LIMIT_ERROR = "Release JSON file exceeds the 1 MB size limit.";
const FETCH_FAILED_ERROR = "Could not load the release JSON URL.";
const ABORTED_ERROR = "Request aborted.";
const TIMEOUT_ERROR = "Timed out loading the release JSON URL.";
const MISSING_FIELDS_ERROR =
  "Release JSON must include filename, an HTTPS url, version, and size.";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOwn(source: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(source, key)) {
    return undefined;
  }
  return source[key];
}

function readNum(
  source: Record<string, unknown>,
  key: string,
  minValue: number,
): number | undefined {
  const rawValue = readOwn(source, key);
  if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue < minValue) {
    return undefined;
  }
  const floored = Math.floor(rawValue);
  return Number.isSafeInteger(floored) ? floored : undefined;
}

function readText(
  source: Record<string, unknown>,
  key: string,
  isFilename = false,
): string | undefined {
  const rawValue = readOwn(source, key);
  if (typeof rawValue !== "string") {
    return undefined;
  }
  const trimmed = rawValue.trim();
  const maxLength = isFilename ? MAX_FILE_LENGTH : MAX_TEXT_LENGTH;
  if (trimmed.length === 0 || trimmed.length > maxLength || CONTROL_CHAR_RE.test(trimmed)) {
    return undefined;
  }
  if (isFilename && (trimmed === "." || UNSAFE_FILE_RE.test(trimmed))) {
    return undefined;
  }
  return trimmed;
}

function readPartitions(source: Record<string, unknown>): string[] | undefined {
  const rawValue = readOwn(source, "firmware_partitions");
  if (!Array.isArray(rawValue)) {
    return undefined;
  }
  const partitions: string[] = [];
  for (const item of rawValue) {
    if (typeof item !== "string") {
      continue;
    }
    const name = item.trim().toLowerCase();
    const isForbidden =
      name === "__proto__" || name === "constructor" || name === "prototype";
    if (PARTITION_NAME_RE.test(name) && !isForbidden) {
      partitions.push(name);
    }
  }
  if (partitions.length === 0) {
    return undefined;
  }
  return partitions;
}

function parseDeltaFlag(rawValue: unknown): boolean | undefined {
  if (typeof rawValue === "boolean") {
    return rawValue;
  }
  if (rawValue === 1) {
    return true;
  }
  if (rawValue === 0) {
    return false;
  }
  if (typeof rawValue !== "string") {
    return undefined;
  }
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  return undefined;
}

export function validateHttpsOtaUrl(rawUrl: string): UrlValidationResult {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { error: EMPTY_URL_ERROR };
  }
  if (trimmed.length > MAX_TEXT_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return { error: INVALID_URL_ERROR };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: INVALID_URL_ERROR };
  }
  if (parsed.protocol !== "https:") {
    return { error: HTTPS_ONLY_ERROR };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { error: CREDENTIALS_ERROR };
  }
  if (parsed.hostname.length === 0) {
    return { error: INVALID_URL_ERROR };
  }
  return { url: parsed.href };
}

function readOptionalUrl(source: Record<string, unknown>, key: string): string | undefined {
  const candidate = readText(source, key);
  if (candidate === undefined) {
    return undefined;
  }
  return validateHttpsOtaUrl(candidate).url;
}

function parseOtaReleaseRecord(value: unknown): OtaReleaseEntry | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const filename = readText(value, "filename", true);
  const url = readOptionalUrl(value, "url");
  const version = readText(value, "version");
  const size = readNum(value, "size", 1);
  if (filename === undefined || url === undefined || version === undefined || size === undefined) {
    return null;
  }

  const entry: OtaReleaseEntry = {
    datetime: readNum(value, "datetime", 0) ?? 0,
    filename,
    size,
    url,
    version,
    id: readText(value, "id") ?? "",
    romtype: readText(value, "romtype") ?? "CUSTOM",
    pre_incremental: readText(value, "pre_incremental"),
  };

  const deltaUrl = readOptionalUrl(value, "delta_url");
  if (deltaUrl !== undefined) {
    entry.delta_url = deltaUrl;
    entry.delta_filename = readText(value, "delta_filename", true);
    entry.delta_id = readText(value, "delta_id");
    entry.delta_size = readNum(value, "delta_size", 1);
  }

  const firmwareUrl = readOptionalUrl(value, "firmware_url");
  if (firmwareUrl !== undefined) {
    entry.firmware_url = firmwareUrl;
    entry.firmware_filename = readText(value, "firmware_filename", true);
    entry.firmware_id = readText(value, "firmware_id");
    entry.firmware_size = readNum(value, "firmware_size", 1);
    entry.firmware_partitions = readPartitions(value);
    entry.firmware_is_delta = parseDeltaFlag(readOwn(value, "firmware_is_delta"));
    entry.firmware_pre_incremental = readText(value, "firmware_pre_incremental");
  }

  return entry;
}

export function parseCustomOtaJson(payload: unknown): OtaReleaseEntry | null {
  if (!isPlainRecord(payload)) {
    return null;
  }
  const responseList = readOwn(payload, "response");
  if (!Array.isArray(responseList)) {
    return parseOtaReleaseRecord(payload);
  }
  let latest: OtaReleaseEntry | null = null;
  for (const item of responseList) {
    const parsed = parseOtaReleaseRecord(item);
    if (parsed === null) {
      continue;
    }
    const isNewer =
      latest === null ||
      parsed.datetime > latest.datetime ||
      (parsed.datetime === latest.datetime && parsed.filename > latest.filename);
    if (isNewer) {
      latest = parsed;
    }
  }
  return latest;
}

function validateResponseMeta(response: Response): string | null {
  if (response.url.length > 0) {
    const finalCheck = validateHttpsOtaUrl(response.url);
    if (finalCheck.url === undefined) {
      return finalCheck.error ?? HTTPS_ONLY_ERROR;
    }
  }
  if (!response.ok) {
    return `Could not load the release JSON (HTTP ${response.status}).`;
  }
  const rawLength = response.headers.get("content-length")?.trim() ?? "";
  if (/^\d+$/.test(rawLength) && Number(rawLength) > MAX_RESPONSE_BYTES) {
    return SIZE_LIMIT_ERROR;
  }
  return null;
}

async function readBoundedText(response: Response, signal: AbortSignal): Promise<string> {
  if (response.body === null) {
    if (signal.aborted) {
      throw new Error(ABORTED_ERROR);
    }
    const text = await response.text();
    if (signal.aborted) {
      throw new Error(ABORTED_ERROR);
    }
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
      throw new Error(SIZE_LIMIT_ERROR);
    }
    return text;
  }

  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  let done = false;

  try {
    while (!done) {
      if (signal.aborted) {
        throw new Error(ABORTED_ERROR);
      }
      const step = await reader.read();
      if (signal.aborted) {
        throw new Error(ABORTED_ERROR);
      }
      done = step.done;
      if (step.value === undefined) {
        continue;
      }
      totalBytes += step.value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        throw new Error(SIZE_LIMIT_ERROR);
      }
      text += decoder.decode(step.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!done) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

export async function fetchOtaJson(
  url: string,
  signal: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<OtaFetchResult> {
  if (signal.aborted) {
    return { error: ABORTED_ERROR };
  }
  const initialCheck = validateHttpsOtaUrl(url);
  if (initialCheck.url === undefined) {
    return { error: initialCheck.error ?? HTTPS_ONLY_ERROR };
  }

  const requestController = new AbortController();
  const onAbort = () => {
    requestController.abort();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    requestController.abort();
  }, timeoutMs);

  try {
    const response = await fetch(initialCheck.url, {
      signal: requestController.signal,
      credentials: "omit",
    });
    const metaError = validateResponseMeta(response);
    if (metaError !== null) {
      await response.body?.cancel().catch(() => undefined);
      return { error: metaError };
    }
    const bodyText = await readBoundedText(response, requestController.signal);
    const parsed = parseCustomOtaJson(JSON.parse(bodyText));
    if (parsed === null) {
      return { error: MISSING_FIELDS_ERROR };
    }
    return { release: parsed };
  } catch (err) {
    if (timedOut) {
      return { error: TIMEOUT_ERROR };
    }
    if (signal.aborted) {
      return { error: ABORTED_ERROR };
    }
    if (err instanceof Error) {
      return { error: err.message };
    }
    return { error: FETCH_FAILED_ERROR };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
