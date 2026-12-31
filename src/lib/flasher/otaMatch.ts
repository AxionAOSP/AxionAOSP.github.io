// SPDX-License-Identifier: Apache-2.0

import type {
  BuildFlavor, CdnFileEntry, LiveDeviceInfo, OfficialDeviceSummary,
  OtaMatchEvaluation, OtaReleaseEntry, PackageArtifactType,
} from "./types";

export const CDN_BASE_URL = "https://cdn.axionos.org";

export interface CdnFileClassification {
  type: PackageArtifactType;
  flavor?: BuildFlavor;
  version?: string;
  partitionName?: string;
}

const MAX_TEXT_LENGTH = 2048;
const MAX_IDENTIFIER_LENGTH = 512;
const IMG_EXT = ".img";
const MD5_HEX_LENGTH = 32;
const DECIMAL_RADIX = 10;
const KNOWN_PARTITIONS: ReadonlySet<string> = new Set([
  "vendor_kernel_boot", "vendor_boot", "init_boot", "vbmeta_system", "vbmeta_vendor", "vbmeta",
  "super_empty", "system_other", "system_ext", "system_dlkm", "vendor_dlkm", "odm_dlkm",
  "recovery", "dtbo", "boot", "system", "vendor", "product", "odm", "pvmfw"]);
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__", "constructor", "prototype",
]);
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
export const SAFE_STEM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FLAVOR_LOOKUP: ReadonlyMap<string, BuildFlavor> = new Map([
  ["VANILLA", "VANILLA"], ["GMS", "GMS"], ["CORE", "GMS"], ["PICO", "GMS"]]);
const RELEASE_TYPES: Readonly<Record<string, true>> = {
  COMMUNITY: true, OFFICIAL: true, UNOFFICIAL: true,
};
const VERSION_TOKEN_PATTERN = /^[0-9]+(?:\.[0-9]+)*$/;
const ALNUM_TOKEN_PATTERN = /^[A-Za-z0-9_]+$/;
const DIGITS_ONLY_PATTERN = /^[0-9]+$/;
const TRAVERSAL_PATTERN = /\\|\.\.|%(?:2e|2f|5c)/i;
const HEX_DIGEST_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/i;
const PARTITION_STEM_PATTERN = /^([a-z][a-z0-9_]*?)(?:_(?:ab|a|b))?(?:-[a-z0-9][a-z0-9._-]*)?$/;
const CUSTOM_VBMETA_PATTERN = /^vbmeta_(?!(?:ab|a|b)$)[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const FIRMWARE_ZIP_PATTERN =
  /^(?:(?:firmware-|radio-|fw_).+|.+-(?:firmware-ota|firmware|radio)(?:-(?:dev-)?delta)?)\.zip$/;
const AXION_FULL_PATTERN = new RegExp(
  "^axion-([0-9]+(?:\\.[0-9]+)*)-[A-Za-z0-9_]+-[0-9]+-" +
  "(?:COMMUNITY|OFFICIAL|UNOFFICIAL)-(GMS|PICO|CORE|VANILLA)-([A-Za-z0-9._-]+)\\.zip$", "i");
const NON_PACKAGE_ZIP_BRANCH = "-(?:otatools|symbols)|[-_]target[_-]files";
const NON_OTA_ZIP_TAIL = "(?:-[a-z0-9._-]+)?\\.zip$";
export const NON_PACKAGE_ZIP_PATTERN = new RegExp(
  `(?:${NON_PACKAGE_ZIP_BRANCH})${NON_OTA_ZIP_TAIL}`, "i");
const NON_OTA_ZIP_SUFFIX = new RegExp(
  `(?:-(?:fastboot|img|dev-delta|delta|firmware-ota|firmware|radio)|` +
  `${NON_PACKAGE_ZIP_BRANCH})${NON_OTA_ZIP_TAIL}`, "i");
const AXION_SUFFIX_PATTERN =
  /(?:-(?:firmware-ota|firmware|radio)(?:-(?:dev-)?delta)?|-(?:dev-)?delta|-fastboot|-img)$/i;
const LOCALE_OPTIONS: Intl.CollatorOptions = {
  sensitivity: "base",
  numeric: true,
};

const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val);
const readOwn = (rec: Record<string, unknown>, key: string): unknown =>
  !FORBIDDEN_KEYS.has(key) && Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;
const readRecordList = (raw: unknown, key: string): Record<string, unknown>[] => {
  const list = isPlainRecord(raw) ? readOwn(raw, key) : undefined;
  return Array.isArray(list) ? list.filter(isPlainRecord) : [];
};
const asSafeText = (val: unknown): string | undefined => {
  const text = typeof val === "string" ? val.trim() : "";
  return text && text.length <= MAX_TEXT_LENGTH && !CONTROL_CHAR_PATTERN.test(text)
    ? text : undefined;
};
const asSafeIdentifier = (val: unknown): string | undefined => {
  const text = asSafeText(val);
  return text && text.length <= MAX_IDENTIFIER_LENGTH && !FORBIDDEN_KEYS.has(text.toLowerCase()) &&
    SAFE_STEM_PATTERN.test(text) ? text : undefined;
};
const parseIntMin = (val: unknown, min: number): number | undefined =>
  typeof val === "number" && Number.isFinite(val) && val >= min ? Math.floor(val) : undefined;
const normalizeHexDigest = (val: unknown): string | undefined => {
  const text = asSafeText(val);
  if (!text || !HEX_DIGEST_PATTERN.test(text)) {
    return undefined;
  }
  return text.toLowerCase();
};
const toMd5 = (hex: string): string => (hex.length === MD5_HEX_LENGTH ? hex : "");
function copyField<T extends object, K extends keyof T>(target: T, key: K, val: T[K] | undefined) {
  if (val !== undefined) {
    target[key] = val;
  }
}
function parseHttpsUrl(val: unknown, expectedOrigin?: string): string | undefined {
  const text = asSafeText(val);
  if (!text) {
    return undefined;
  }
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
      return undefined;
    }
    if (expectedOrigin !== undefined && parsed.origin !== expectedOrigin) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}
function parseSafePath(val: unknown, allowSlash: boolean): string | undefined {
  const text = asSafeText(val);
  const bad = !text || text.length > MAX_IDENTIFIER_LENGTH || /[?#]/.test(text) ||
    TRAVERSAL_PATTERN.test(text) || text.startsWith("/") || text.endsWith("/") ||
    (!allowSlash && text.includes("/"));
  return !bad && text.split("/").every((seg) => seg.length > 0 && seg !== ".") ? text : undefined;
}
function resolveCdnHttpsUrl(val: unknown, codename: string): string | undefined {
  const text = asSafeText(val);
  if (!text || text.startsWith("//") || TRAVERSAL_PATTERN.test(text)) {
    return undefined;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) {
    return parseHttpsUrl(text, CDN_BASE_URL);
  }
  const hasSlash = text.startsWith("/");
  const rel = hasSlash ? text.slice(1) : text;
  if (!parseSafePath(rel, true)) {
    return undefined;
  }
  const prefixed = hasSlash ||
    (rel.includes("/") && rel.split("/")[0]?.toLowerCase() === codename.toLowerCase());
  const target = prefixed ? `/${rel}` : `/${encodeURIComponent(codename)}/${rel}`;
  return parseHttpsUrl(`${CDN_BASE_URL}${target}`, CDN_BASE_URL);
}
interface ParsedAxionFilename {
  version?: string;
  flavor?: BuildFlavor;
  codename?: string;
}
function parseAxionFallback(filename: string): ParsedAxionFilename {
  const tokens = filename.replace(/\.zip$/i, "").split("-");
  if (tokens.length < 3 || tokens[0].toLowerCase() !== "axion" ||
    !VERSION_TOKEN_PATTERN.test(tokens[1])) {
    return {};
  }
  const version = tokens[1];
  if (tokens.length >= 7 && ALNUM_TOKEN_PATTERN.test(tokens[2]) &&
    DIGITS_ONLY_PATTERN.test(tokens[3]) && Object.hasOwn(RELEASE_TYPES, tokens[4].toUpperCase()) &&
    tokens[6].length > 0) {
    return { version, flavor: FLAVOR_LOOKUP.get(tokens[5].toUpperCase()) };
  }
  const next = tokens[3];
  const isShortFlavor = Boolean(next) && ALNUM_TOKEN_PATTERN.test(next) &&
    !DIGITS_ONLY_PATTERN.test(next);
  return {
    version,
    flavor: isShortFlavor ? FLAVOR_LOOKUP.get(tokens[2].toUpperCase()) : undefined,
  };
}
function parseAxionFilename(filename: string): ParsedAxionFilename {
  const full = AXION_FULL_PATTERN.exec(filename);
  if (!full) {
    return parseAxionFallback(filename);
  }
  return {
    version: full[1],
    flavor: FLAVOR_LOOKUP.get(full[2].toUpperCase()),
    codename: full[3].replace(AXION_SUFFIX_PATTERN, "") || undefined,
  };
}
function pickHttpsFields<K extends string>(raw: unknown, keys: readonly K[]) {
  const links: Partial<Record<K, string>> = {};
  if (isPlainRecord(raw)) {
    for (const key of keys) {
      copyField(links, key, parseHttpsUrl(readOwn(raw, key)));
    }
  }
  return Object.keys(links).length > 0 ? links : undefined;
}

function classifyZipType(baseName: string, lower: string): PackageArtifactType {
  if (!lower.endsWith(".zip")) {
    return "unknown";
  }
  if (FIRMWARE_ZIP_PATTERN.test(lower)) {
    return "firmware-ota";
  }
  const hasEnd = (end: string) => lower.endsWith(end) && lower.length > end.length;
  if (hasEnd("-fastboot.zip") || hasEnd("-img.zip")) {
    return "fastboot-updatepackage";
  }
  if (hasEnd("-dev-delta.zip")) {
    return "dev-delta-ota";
  }
  if (hasEnd("-delta.zip")) {
    return "delta-ota";
  }
  if (AXION_FULL_PATTERN.test(baseName) && !NON_OTA_ZIP_SUFFIX.test(lower)) {
    return "full-ota";
  }
  return "unknown";
}

export function parsePartitionStem(
  stem: string,
  extraPartitions?: ReadonlySet<string>,
): string | undefined {
  const safe = asSafeIdentifier(stem.toLowerCase());
  const base = safe ? PARTITION_STEM_PATTERN.exec(safe)?.[1] : undefined;
  if (!base) {
    return undefined;
  }
  return KNOWN_PARTITIONS.has(base) ||
    CUSTOM_VBMETA_PATTERN.test(base) ||
    extraPartitions?.has(base)
    ? base
    : undefined;
}

export function classifyCdnFile(name: string): CdnFileClassification {
  const safePath = parseSafePath(name, true);
  if (!safePath) {
    return { type: "unknown" };
  }
  const baseName = safePath.split("/").pop() ?? "";
  const lower = baseName.toLowerCase();
  if (lower.endsWith(IMG_EXT)) {
    const partitionName = parsePartitionStem(lower.slice(0, -IMG_EXT.length));
    return partitionName ? { type: "partition-image", partitionName } : { type: "unknown" };
  }
  const type = classifyZipType(baseName, lower);
  if (type === "unknown") {
    return { type: "unknown" };
  }
  const parsed = parseAxionFilename(baseName);
  const result: CdnFileClassification = { type };
  copyField(result, "flavor", parsed.flavor);
  copyField(result, "version", parsed.version);
  return result;
}

export function parseOfficialDevicesPayload(raw: unknown): OfficialDeviceSummary[] {
  const devices: OfficialDeviceSummary[] = [];
  const seen = new Set<string>();
  for (const item of readRecordList(raw, "devices")) {
    const codename = asSafeIdentifier(readOwn(item, "codename"));
    const name = asSafeText(readOwn(item, "name"));
    const brand = asSafeText(readOwn(item, "brand"));
    if (!codename || !name || !brand || seen.has(codename.toLowerCase())) {
      continue;
    }
    seen.add(codename.toLowerCase());
    const rawIds = readOwn(item, "maintainer_ids");
    const device: OfficialDeviceSummary = {
      codename,
      name,
      brand,
      status: asSafeText(readOwn(item, "status")) ?? "inactive",
      maintainer_ids: Array.isArray(rawIds)
        ? rawIds.map(asSafeText).filter((entry): entry is string => entry !== undefined) : [],
    };
    for (const key of ["support_group", "guide", "changelog"] as const) {
      copyField(device, key, parseHttpsUrl(readOwn(item, key)));
    }
    copyField(device, "images",
      pickHttpsFields(readOwn(item, "images"), ["banner", "banner_lower", "fallback"]));
    copyField(device, "ota", pickHttpsFields(readOwn(item, "ota"), ["gms", "vanilla"]));
    devices.push(device);
  }
  const rank = (status: string) => (status.toLowerCase() === "active" ? 0 : 1);
  return devices.sort((left, right) => (rank(left.status) - rank(right.status)) ||
    left.brand.localeCompare(right.brand, undefined, LOCALE_OPTIONS) ||
    left.name.localeCompare(right.name, undefined, LOCALE_OPTIONS) ||
    left.codename.localeCompare(right.codename, undefined, LOCALE_OPTIONS));
}
function attachOptionalOtaFields(item: OtaReleaseEntry, row: Record<string, unknown>): void {
  copyField(item, "pre_incremental", asSafeText(readOwn(row, "pre_incremental")));
  copyField(item, "delta_filename", parseSafePath(readOwn(row, "delta_filename"), false));
  copyField(item, "delta_id", normalizeHexDigest(readOwn(row, "delta_id")));
  copyField(item, "delta_url", parseHttpsUrl(readOwn(row, "delta_url")));
  copyField(item, "delta_size", parseIntMin(readOwn(row, "delta_size"), 1));
  copyField(item, "firmware_filename", parseSafePath(readOwn(row, "firmware_filename"), false));
  copyField(item, "firmware_id", normalizeHexDigest(readOwn(row, "firmware_id")));
  copyField(item, "firmware_url", parseHttpsUrl(readOwn(row, "firmware_url")));
  copyField(item, "firmware_size", parseIntMin(readOwn(row, "firmware_size"), 1));
  copyField(item, "firmware_pre_incremental", asSafeText(readOwn(row, "firmware_pre_incremental")));
  const rawParts = readOwn(row, "firmware_partitions");
  const parts = Array.isArray(rawParts)
    ? rawParts.map((part) => asSafeIdentifier(part)?.toLowerCase())
      .filter((part): part is string => part !== undefined) : [];
  copyField(item, "firmware_partitions", parts.length > 0 ? parts : undefined);
  copyField(item, "firmware_is_delta", parseFirmwareIsDelta(readOwn(row, "firmware_is_delta")));
}
const FIRMWARE_DELTA_TOKENS = new Map<string, boolean>([
  ["", false],
  ["false", false],
  ["0", false],
  ["true", true],
  ["1", true],
]);
function parseFirmwareIsDelta(val: unknown): boolean | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val === "boolean") {
    return val;
  }
  if (val === 0) {
    return false;
  }
  if (val === 1) {
    return true;
  }
  if (typeof val === "string") {
    return FIRMWARE_DELTA_TOKENS.get(val.trim().toLowerCase()) ?? true;
  }
  return true;
}

export function parseOtaJsonPayload(
  raw: unknown, codename: string, flavor: BuildFlavor): OtaReleaseEntry[] {
  const target = asSafeIdentifier(codename)?.toLowerCase();
  if (!target) {
    return [];
  }
  const releases: OtaReleaseEntry[] = [];
  for (const row of readRecordList(raw, "response")) {
    const filename = parseSafePath(readOwn(row, "filename"), false);
    const id = normalizeHexDigest(readOwn(row, "id"));
    const url = parseHttpsUrl(readOwn(row, "url"));
    const version = asSafeText(readOwn(row, "version"));
    const parsed = filename ? parseAxionFilename(filename) : undefined;
    if (!filename || !id || !url || !version || classifyCdnFile(filename).type !== "full-ota" ||
      (parsed?.flavor && parsed.flavor !== flavor) ||
      (parsed?.codename && parsed.codename.toLowerCase() !== target)) {
      continue;
    }
    const entry: OtaReleaseEntry = {
      datetime: parseIntMin(readOwn(row, "datetime"), 0) ?? 0,
      filename,
      id,
      romtype: asSafeText(readOwn(row, "romtype")) ?? "OFFICIAL",
      size: parseIntMin(readOwn(row, "size"), 0) ?? 0,
      url,
      version,
    };
    attachOptionalOtaFields(entry, row);
    releases.push(entry);
  }
  return releases.sort((l, r) => r.datetime - l.datetime || r.filename.localeCompare(l.filename));
}

export function parseCdnDirectoryListing(raw: unknown, codename: string): CdnFileEntry[] {
  const safeCodename = asSafeIdentifier(codename);
  if (!safeCodename) {
    return [];
  }
  const files: CdnFileEntry[] = [];
  for (const rawFile of readRecordList(raw, "files")) {
    const name = parseSafePath(readOwn(rawFile, "name"), true);
    const rawUrl = asSafeText(readOwn(rawFile, "url"));
    const absoluteUrl = rawUrl ? resolveCdnHttpsUrl(rawUrl, safeCodename) : undefined;
    if (!name || !rawUrl || !absoluteUrl) {
      continue;
    }
    files.push({
      name,
      size: parseIntMin(readOwn(rawFile, "size"), 0) ?? 0,
      checksum: normalizeHexDigest(readOwn(rawFile, "checksum")) ?? "",
      downloads: parseIntMin(readOwn(rawFile, "downloads"), 0) ?? 0,
      date: asSafeText(readOwn(rawFile, "date")) ?? "",
      url: rawUrl,
      absoluteUrl,
      ...classifyCdnFile(name),
    });
  }
  return files
    .map((entry) => ({ entry, timestamp: Date.parse(entry.date) }))
    .sort((left, right) => {
      const leftValid = Number.isFinite(left.timestamp);
      const rightValid = Number.isFinite(right.timestamp);
      if (leftValid !== rightValid) {
        return leftValid ? -1 : 1;
      }
      if (leftValid && right.timestamp !== left.timestamp) {
        return right.timestamp - left.timestamp;
      }
      return right.entry.name.localeCompare(left.entry.name);
    })
    .map(({ entry }) => entry);
}
function getDeltaBlockReason(
  deviceInfo: LiveDeviceInfo | null,
  release: OtaReleaseEntry,
  parsed: ParsedAxionFilename,
  isNewer: boolean | null,
): string | undefined {
  const devCode = deviceInfo?.codename.trim().toLowerCase() ?? "";
  if (parsed.codename && devCode !== parsed.codename.toLowerCase()) {
    return `Connected phone does not match ${parsed.codename}; using full update.`;
  }
  const devType = asSafeText(deviceInfo?.installedReleaseType)?.toLowerCase() ?? "";
  const relType = asSafeText(release.romtype)?.toLowerCase() ?? "";
  if (!devType || !relType || devType !== relType) {
    return "Installed release type does not match this build; using full update.";
  }
  if (!deviceInfo?.installedFlavor || !parsed.flavor) {
    return "Installed variant could not be confirmed; using full update.";
  }
  if (deviceInfo.installedFlavor !== parsed.flavor) {
    return "Installed variant does not match this build; using full update.";
  }
  if (isNewer === false) {
    return "Selected build is not newer than what is installed; using full update.";
  }
  return undefined;
}
function hasCompatibleFirmwareOta(
  deviceInfo: LiveDeviceInfo | null, release: OtaReleaseEntry, isDeltaBlocked: boolean): boolean {
  const hasMeta = Boolean(parseHttpsUrl(release.firmware_url) &&
    normalizeHexDigest(release.firmware_id) && parseIntMin(release.firmware_size, 1));
  const rawPre = release.firmware_pre_incremental;
  const isDelta = release.firmware_is_delta === true ||
    (typeof rawPre === "string" && rawPre.trim().length > 0);
  const fwPre = asSafeText(rawPre);
  return hasMeta && (!isDelta || Boolean(
    deviceInfo && !isDeltaBlocked && fwPre && deviceInfo.installedIncremental?.trim() === fwPre));
}
interface DeltaBlockContext {
  deltaAvailable: boolean;
  suppressed: boolean;
  deviceInfo: LiveDeviceInfo | null;
  blockReason: string | undefined;
  installed: string;
  baseBuild: string;
}

function hasFailedDeltaId(
  failedDeltaIds: ReadonlySet<string> | undefined, deltaId: string): boolean {
  if (!deltaId || !failedDeltaIds) {
    return false;
  }
  for (const item of failedDeltaIds) {
    if (item.trim().toLowerCase() === deltaId) {
      return true;
    }
  }
  return false;
}
function getDeltaRecommendationReason(ctx: DeltaBlockContext): string | undefined {
  if (!ctx.deltaAvailable) {
    return "No delta update is available for this build.";
  }
  if (ctx.suppressed) {
    return "Delta update failed earlier on this phone; using full update.";
  }
  if (!ctx.deviceInfo) {
    return "Connect your phone in ADB mode to check the installed build.";
  }
  if (ctx.blockReason !== undefined) {
    return ctx.blockReason;
  }
  if (!ctx.installed) {
    return "Installed build could not be read; using full update.";
  }
  if (ctx.installed !== ctx.baseBuild) {
    return `Installed build (${ctx.installed}) does not match required base ` +
      `(${ctx.baseBuild}); using full update.`;
  }
  return undefined;
}
function resolveRecommendedDelta(
  deviceInfo: LiveDeviceInfo | null, release: OtaReleaseEntry, blockReason: string | undefined,
  failedDeltaIds?: ReadonlySet<string>) {
  const baseBuild = asSafeText(release.pre_incremental) ?? "";
  const deltaUrl = parseHttpsUrl(release.delta_url) ?? "";
  const deltaId = normalizeHexDigest(release.delta_id) ?? "";
  const deltaSize = parseIntMin(release.delta_size, 1) ?? 0;
  const deltaFilename = parseSafePath(release.delta_filename, false) ??
    `${release.filename.replace(/\.zip$/i, "")}-delta.zip`;
  const deltaAvailable = Boolean(baseBuild && deltaUrl && deltaId && deltaSize > 0);
  const installed = deviceInfo?.installedIncremental?.trim() ?? "";
  const blocked = getDeltaRecommendationReason({
    deltaAvailable,
    suppressed: hasFailedDeltaId(failedDeltaIds, deltaId),
    deviceInfo,
    blockReason,
    installed,
    baseBuild,
  });
  const eligible = deltaAvailable && blocked === undefined;
  const [fullUrl, fullSize] = [parseHttpsUrl(release.url) ?? "", parseIntMin(release.size, 0) ?? 0];
  const fullMd5 = toMd5(normalizeHexDigest(release.id) ?? "");
  return {
    eligibleForDelta: eligible,
    deltaAvailable,
    deltaReason: blocked ??
      `Installed build (${installed}) matches required base (${baseBuild}).`,
    deltaSavingsBytes: deltaAvailable ? Math.max(0, fullSize - deltaSize) : 0,
    recommendedType: eligible ? ("delta-ota" as const) : ("full-ota" as const),
    recommendedUrl: eligible ? deltaUrl : fullUrl,
    recommendedFilename: eligible ? deltaFilename : release.filename,
    recommendedSize: eligible ? deltaSize : fullSize,
    recommendedMd5: eligible ? toMd5(deltaId) : fullMd5,
    fallbackFullUrl: fullUrl,
    fallbackFullFilename: release.filename,
    fallbackFullSize: fullSize,
    fallbackFullMd5: fullMd5,
  };
}

export function evaluateOtaMatch(
  deviceInfo: LiveDeviceInfo | null, release: OtaReleaseEntry,
  failedDeltaIds?: ReadonlySet<string>): OtaMatchEvaluation {
  const dDate = deviceInfo?.installedBuildDateUtc;
  const isNewer = typeof dDate === "number" && Number.isFinite(dDate) && dDate > 0 &&
    Number.isFinite(release.datetime) && release.datetime > 0 ? release.datetime > dDate : null;
  const parsed = parseAxionFilename(release.filename);
  const isFlavorMismatch = Boolean(
    deviceInfo?.installedFlavor && parsed.flavor && deviceInfo.installedFlavor !== parsed.flavor);
  const blockReason = getDeltaBlockReason(deviceInfo, release, parsed, isNewer);
  const major = (ver: string) => Number.parseInt(/^\s*(\d+)/.exec(ver)?.[1] ?? "", DECIMAL_RADIX);
  const [devMaj, relMaj] = [major(deviceInfo?.installedVersion ?? ""), major(release.version)];
  return {
    ...resolveRecommendedDelta(deviceInfo, release, blockReason, failedDeltaIds),
    hasFirmwareOta: hasCompatibleFirmwareOta(deviceInfo, release, blockReason !== undefined),
    isNewerThanInstalled: isNewer,
    isFlavorMismatch,
    isMajorUpgrade: Number.isSafeInteger(devMaj) && Number.isSafeInteger(relMaj) && relMaj > devMaj,
  };
}
