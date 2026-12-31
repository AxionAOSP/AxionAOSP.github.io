// SPDX-License-Identifier: Apache-2.0

import { parseAndroidInfo } from "./fastbootMetadata";
import {
  CONTROL_CHAR_PATTERN,
  FORBIDDEN_KEYS,
  NON_PACKAGE_ZIP_PATTERN,
  SAFE_STEM_PATTERN,
  classifyCdnFile,
  parsePartitionStem,
} from "./otaMatch";
import type { PackageArtifactType, ZipOtaMetadata } from "./types";
import {
  readZipDirectory,
  readZipEntryBlob,
  readZipEntryBytes,
  type ZipEntryRecord,
} from "./zipParser";

export { readZipDirectory, readZipEntryBlob, readZipEntryBytes };
export type { ZipEntryRecord };

const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_ENTRY_PATH_LENGTH = 4096;
const CRAU_MAGIC: readonly number[] = [0x43, 0x72, 0x41, 0x55];
const LINE_SPLIT_PATTERN = /\r?\n/;
const DEVICE_SPLIT_PATTERN = /[|:,]/;
const DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const POSITIVE_INTEGER_PATTERN = /^[0-9]+$/;
const BROWSER_COPY_SUFFIX_PATTERN = /(?: \([0-9]+\))+$/;
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c)/i;
const LOCAL_FASTBOOT_ZIP_PATTERN = new RegExp(
  "^(?:image-[a-z0-9][a-z0-9._-]*|" +
  "[a-z0-9][a-z0-9._-]*-(?:img|fastboot)-[a-z0-9][a-z0-9._-]*)\\.zip$",
);
const LOCAL_EXTRA_PARTITIONS: ReadonlySet<string> = new Set([
  "bootloader", "radio", "modem", "super", "misc",
]);
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function normalizeRelativePath(rawPath: string, allowDirectory: boolean): string | null {
  if (!rawPath || rawPath.length > MAX_ENTRY_PATH_LENGTH || CONTROL_CHAR_PATTERN.test(rawPath)) {
    return null;
  }
  const unified = rawPath.replaceAll("\\", "/");
  const isDirectory = unified.endsWith("/");
  const trimmed = isDirectory ? unified.slice(0, -1) : unified;
  if (
    unified.startsWith("/") ||
    DRIVE_PREFIX_PATTERN.test(unified) ||
    (isDirectory && !allowDirectory) ||
    trimmed.length === 0
  ) {
    return null;
  }
  const hasInvalidSegment = trimmed
    .split("/")
    .some((segment) => segment.length === 0 || segment === "." || segment === "..");
  return hasInvalidSegment ? null : unified;
}

function indexZipEntries(entries: ZipEntryRecord[]): {
  byPath: Map<string, ZipEntryRecord>;
  imageEntries: string[];
} {
  const byPath = new Map<string, ZipEntryRecord>();
  const imageEntries: string[] = [];
  for (const entry of entries) {
    const normalized = normalizeRelativePath(entry.filename, true);
    if (normalized === null) {
      throw new Error(`Unsafe ZIP entry path: ${entry.filename}`);
    }
    if (normalized.endsWith("/")) {
      if (entry.uncompressedSize !== 0 || entry.compressedSize !== 0) {
        throw new Error(`Directory ZIP entry carries data: ${entry.filename}`);
      }
      continue;
    }
    if (byPath.has(normalized)) {
      throw new Error(`Duplicate ZIP entry path: ${normalized}`);
    }
    byPath.set(normalized, entry);
    if (normalized.toLowerCase().endsWith(".img")) {
      imageEntries.push(normalized);
    }
  }
  return {
    byPath,
    imageEntries,
  };
}

function hasCrauMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= CRAU_MAGIC.length &&
    CRAU_MAGIC.every((expectedByte, index) => bytes[index] === expectedByte)
  );
}

async function verifyPayloadBinMagic(blob: Blob, entry: ZipEntryRecord): Promise<boolean> {
  if (entry.uncompressedSize < CRAU_MAGIC.length) {
    return false;
  }
  if (entry.compressionMethod === ZIP_METHOD_STORE) {
    const entryBlob = await readZipEntryBlob(blob, entry);
    return hasCrauMagic(new Uint8Array(await entryBlob.slice(0, CRAU_MAGIC.length).arrayBuffer()));
  }
  if (
    entry.compressionMethod === ZIP_METHOD_DEFLATE &&
    entry.uncompressedSize <= MAX_METADATA_BYTES
  ) {
    return hasCrauMagic(await readZipEntryBytes(blob, entry, MAX_METADATA_BYTES));
  }
  return false;
}

function parseKeyValueMap(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const rawLine of text.split(LINE_SPLIT_PATTERN)) {
    const line = rawLine.trim();
    const equalsIndex = line.indexOf("=");
    if (line.length === 0 || line.startsWith("#") || equalsIndex <= 0) {
      continue;
    }
    const key = line.slice(0, equalsIndex).trim();
    if (key.length > 0) {
      fields.set(key, line.slice(equalsIndex + 1).trim());
    }
  }
  return fields;
}

function parsePreDeviceList(rawValue: string | undefined): string[] {
  if (!rawValue) {
    return [];
  }
  const devices = rawValue
    .split(DEVICE_SPLIT_PATTERN)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !FORBIDDEN_KEYS.has(part));
  return [...new Set(devices)];
}

function parseOtaMetadataFields(text: string | null) {
  const fields = text ? parseKeyValueMap(text) : new Map<string, string>();
  const rawOtaType = fields.get("ota-type");
  const rawTimestamp = fields.get("post-timestamp");
  const parsedTimestamp =
    rawTimestamp && POSITIVE_INTEGER_PATTERN.test(rawTimestamp)
      ? Number(rawTimestamp)
      : Number.NaN;
  return {
    preDevice: parsePreDeviceList(fields.get("pre-device")),
    preBuildIncremental: fields.get("pre-build-incremental") || null,
    postBuildIncremental: fields.get("post-build-incremental") || null,
    postTimestamp:
      Number.isSafeInteger(parsedTimestamp) && parsedTimestamp > 0 ? parsedTimestamp : null,
    otaType: rawOtaType ? rawOtaType.toUpperCase() : null,
  };
}

function parseNonEmptyLines(text: string, stripComments: boolean): string[] {
  return text
    .split(LINE_SPLIT_PATTERN)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (!stripComments || !line.startsWith("#")));
}

async function readOptionalText(
  blob: Blob,
  byPath: Map<string, ZipEntryRecord>,
  path: string,
): Promise<string | null> {
  const entry = byPath.get(path);
  if (!entry) {
    return null;
  }
  return textDecoder.decode(await readZipEntryBytes(blob, entry, MAX_METADATA_BYTES));
}

export async function inspectZipPackage(blob: Blob): Promise<ZipOtaMetadata> {
  const { byPath, imageEntries } = indexZipEntries(await readZipDirectory(blob));
  const metadataText = await readOptionalText(blob, byPath, "META-INF/com/android/metadata");
  const propsText = await readOptionalText(blob, byPath, "payload_properties.txt");
  const fastbootInfoText = await readOptionalText(blob, byPath, "fastboot-info.txt");
  const androidInfoText = await readOptionalText(blob, byPath, "android-info.txt");
  const payloadEntry = byPath.get("payload.bin");
  return {
    ...parseOtaMetadataFields(metadataText),
    hasPayloadBin: payloadEntry ? await verifyPayloadBinMagic(blob, payloadEntry) : false,
    payloadProperties: propsText ? parseNonEmptyLines(propsText, false) : [],
    hasFastbootInfo: fastbootInfoText !== null,
    fastbootInfoCommands: fastbootInfoText ? parseNonEmptyLines(fastbootInfoText, true) : [],
    androidInfoRequirements: androidInfoText ? parseAndroidInfo(androidInfoText) : {},
    imageEntries,
  };
}

function extractCleanStem(baseName: string): string | null {
  const stem = baseName.slice(0, -4).replace(BROWSER_COPY_SUFFIX_PATTERN, "");
  if (
    !SAFE_STEM_PATTERN.test(stem) ||
    stem.includes("..") ||
    stem.endsWith(".") ||
    FORBIDDEN_KEYS.has(stem.toLowerCase())
  ) {
    return null;
  }
  return stem;
}

function classifyLocalImgStem(stem: string): string | undefined {
  const lower = stem.toLowerCase();
  const direct = parsePartitionStem(lower, LOCAL_EXTRA_PARTITIONS);
  if (direct) {
    return direct;
  }
  const dashIndex = lower.lastIndexOf("-");
  if (dashIndex <= 0) {
    return undefined;
  }
  return parsePartitionStem(lower.slice(dashIndex + 1), LOCAL_EXTRA_PARTITIONS);
}

function classifyLocalZipStem(stem: string): PackageArtifactType {
  const cleanName = `${stem}.zip`;
  const lowerName = cleanName.toLowerCase();
  if (NON_PACKAGE_ZIP_PATTERN.test(lowerName)) {
    return "unknown";
  }
  const cdn = classifyCdnFile(cleanName);
  if (cdn.type !== "unknown") {
    return cdn.type;
  }
  return LOCAL_FASTBOOT_ZIP_PATTERN.test(lowerName) ? "fastboot-updatepackage" : "unknown";
}

export function classifyLocalFilename(filename: string): {
  type: PackageArtifactType;
  partitionName?: string;
} {
  const normalized = normalizeRelativePath(filename.trim(), false);
  if (normalized === null || ENCODED_TRAVERSAL_PATTERN.test(normalized)) {
    return { type: "unknown" };
  }
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1);
  const lowerName = baseName.toLowerCase();
  if (!lowerName.endsWith(".img") && !lowerName.endsWith(".zip")) {
    return { type: "unknown" };
  }
  const stem = extractCleanStem(baseName);
  if (stem === null) {
    return { type: "unknown" };
  }
  if (lowerName.endsWith(".img")) {
    const partitionName = classifyLocalImgStem(stem);
    return partitionName ? { type: "partition-image", partitionName } : { type: "unknown" };
  }
  return { type: classifyLocalZipStem(stem) };
}
