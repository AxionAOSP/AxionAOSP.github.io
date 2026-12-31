// SPDX-License-Identifier: Apache-2.0
import { classifyLocalFilename, inspectZipPackage } from "@/lib/flasher/zipReader";
import type {
  LocalPackageSelection,
  PackageArtifactType,
  ZipOtaMetadata,
} from "@/lib/flasher/types";

const SUPPORTED_EXT_RE = /(?:^|[/\\])[^/\\]+\.(?:zip|img)$/i;

const PATH_SEPARATOR_RE = /[\\/]/;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

export const UNSUPPORTED_EXT_ERROR =
  "Only .zip packages and .img partition images are supported.";

function isSupportedFilename(name: string): boolean {
  return !CONTROL_CHAR_RE.test(name) && SUPPORTED_EXT_RE.test(name.trim());
}

function isUnsafeImageFallback(name: string): boolean {
  return (
    PATH_SEPARATOR_RE.test(name) ||
    name.includes("..") ||
    name.includes(":") ||
    ENCODED_TRAVERSAL_RE.test(name)
  );
}

export function getPackagesSignature(packages: LocalPackageSelection[]): string {
  return packages
    .map((entry) => `${entry.file.name}:${entry.file.size}:${entry.type}`)
    .join("\0");
}

export function refineZipArtifactType(
  initialType: PackageArtifactType,
  metadata: ZipOtaMetadata,
): PackageArtifactType {
  const hasRequirements = Object.entries(metadata.androidInfoRequirements).some(
    ([reqKey, values]) => reqKey.length > 0 && values.length > 0,
  );
  const isLegacyFastboot =
    !metadata.hasPayloadBin &&
    metadata.imageEntries.length > 0 &&
    hasRequirements;

  if (metadata.hasFastbootInfo || isLegacyFastboot) {
    return "fastboot-updatepackage";
  }

  if (
    metadata.preBuildIncremental &&
    (initialType === "unknown" ||
      initialType === "full-ota" ||
      (metadata.hasPayloadBin && initialType === "fastboot-updatepackage"))
  ) {
    return "delta-ota";
  }

  if (
    metadata.hasPayloadBin &&
    (initialType === "unknown" || initialType === "fastboot-updatepackage")
  ) {
    return "full-ota";
  }

  return initialType;
}

export function sanitizePartitionName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .replace(/^-+/, "");
  const lower = cleaned.toLowerCase();

  if (!cleaned || lower === "__proto__" || lower === "constructor" || lower === "prototype") {
    return "";
  }

  return cleaned;
}

export async function inspectSingleFile(
  file: File,
  additions: LocalPackageSelection[],
  errors: string[],
  isCancelled: () => boolean = () => false,
): Promise<void> {
  if (isCancelled()) return;
  const trimmed = file.name.trim();
  if (!isSupportedFilename(file.name)) {
    errors.push(`${file.name}: ${UNSUPPORTED_EXT_ERROR}`);
    return;
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    errors.push(`${file.name}: File is empty and cannot be flashed.`);
    return;
  }

  const classified = classifyLocalFilename(file.name);
  if (!trimmed.toLowerCase().endsWith(".zip")) {
    const fallback = isUnsafeImageFallback(trimmed) ? "" : trimmed.replace(/\.img$/i, "");
    const partitionName = sanitizePartitionName(classified.partitionName ?? fallback);
    additions.push({ file, type: "partition-image", partitionName });
    return;
  }

  try {
    const metadata = await inspectZipPackage(file);
    if (isCancelled()) return;
    additions.push({
      file,
      type: refineZipArtifactType(classified.type, metadata),
      partitionName: classified.partitionName,
      metadata,
    });
  } catch (err) {
    if (isCancelled()) return;
    const reason = err instanceof Error ? err.message : "Could not read ZIP directory.";
    errors.push(`${file.name}: ${reason}`);
  }
}

export async function inspectIncomingFiles(
  files: File[],
  isCancelled: () => boolean,
): Promise<[LocalPackageSelection[], string[]]> {
  const additions: LocalPackageSelection[] = [];
  const errors: string[] = [];

  if (isCancelled() || files.length === 0) {
    return [additions, errors];
  }

  if (!files.some((file) => isSupportedFilename(file.name))) {
    return [additions, [UNSUPPORTED_EXT_ERROR]];
  }

  for (const file of files) {
    if (isCancelled()) {
      break;
    }
    await inspectSingleFile(file, additions, errors, isCancelled);
  }

  return [additions, errors];
}

export function mergePackageSelections(
  prev: LocalPackageSelection[],
  additions: LocalPackageSelection[],
): LocalPackageSelection[] {
  const merged = [...prev];

  for (const item of additions) {
    const lowerName = item.file.name.toLowerCase();
    const existingIndex = merged.findIndex(
      (entry) => entry.file.name.toLowerCase() === lowerName,
    );

    if (existingIndex >= 0) {
      merged[existingIndex] = item;
    } else {
      merged.push(item);
    }
  }

  return merged;
}

export function updatePartitionSelection(
  prev: LocalPackageSelection[],
  filename: string,
  nextValue: string,
): LocalPackageSelection[] {
  const partitionName = sanitizePartitionName(nextValue);

  return prev.map((entry) => {
    if (entry.file.name !== filename) {
      return entry;
    }
    return { ...entry, partitionName };
  });
}
