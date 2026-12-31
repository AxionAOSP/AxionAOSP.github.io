// SPDX-License-Identifier: Apache-2.0
import type { FastbootInfoTask } from "./fastbootMetadata";
import { CONTROL_CHAR_PATTERN, FORBIDDEN_KEYS } from "./otaMatch";
import type { LiveDeviceInfo, SlotFlashPolicy } from "./types";
import { assertNotAborted } from "./usbDevice";
import type { ZipEntryRecord } from "./zipReader";

export const MAX_FASTBOOT_DEFLATE_BYTES = 1536 * 1024 * 1024;
export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;
const MAX_ENTRY_PATH_LENGTH = 4096;
const UNKNOWN_PHYSICAL_RANK = 99;
const LOGICAL_RANK_BASE = 100;
const WIPE_RANK = 200;
const REJECT_PREFIX = "reject:";
const REQUIRE_FOR_PRODUCT_PREFIX = "require-for-product:";
const UNSAFE_PATH_RE = /%(?:2e|2f|5c)|^[A-Za-z]:/i;
const SAFE_PARTITION_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SAFE_VAR_RE = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
const SLOT_SUFFIX_RE = /_(?:a|b|ab)$/i;

const SECONDARY_PARTITIONS: Readonly<Record<string, string>> = {
  boot_other: "boot",
  system_other: "system",
  vendor_other: "vendor",
};
const WIPE_PARTITIONS: ReadonlySet<string> = new Set(["userdata", "cache", "metadata"]);

const PHYSICAL_ORDER: readonly string[] = [
  "bootloader", "radio", "modem", "bl1", "bl2", "bl31", "tzsw", "gsa", "ldfw", "abl", "xbl",
  "xbl_config", "boot", "init_boot", "vendor_boot", "vendor_kernel_boot", "recovery", "dtbo",
  "pvmfw", "vbmeta", "vbmeta_system", "vbmeta_vendor", "super",
];

const LOGICAL_ORDER: readonly string[] = [
  "system", "system_other", "system_ext", "system_dlkm",
  "product", "vendor", "vendor_dlkm", "odm", "odm_dlkm",
];

type FastbootVarReader = (name: string) => Promise<string | null>;

interface FallbackEntry {
  stem: string;
  partition: string;
  filename: string;
  slotOther: boolean;
  rank: number;
}

export function stripSlotSuffix(partition: string): string {
  return partition.trim().toLowerCase().replace(SLOT_SUFFIX_RE, "");
}

export function isLogicalPartition(partition: string): boolean {
  return LOGICAL_ORDER.includes(stripSlotSuffix(partition));
}

function foldVarValue(varKey: string, value: string): string {
  return varKey === "product" ? value.trim().toLowerCase() : value.trim();
}

function matchesVarValue(varKey: string, expected: string, live: string): boolean {
  const foldedExpected = foldVarValue(varKey, expected);
  const foldedLive = foldVarValue(varKey, live);
  if (foldedExpected.endsWith("*")) {
    return foldedLive.startsWith(foldedExpected.slice(0, -1));
  }
  return foldedExpected === foldedLive;
}

export function assertSafePartition(partition: string): string {
  const trimmed = partition.trim();
  if (!SAFE_PARTITION_RE.test(trimmed) || FORBIDDEN_KEYS.has(stripSlotSuffix(trimmed))) {
    throw new Error(`Unsafe fastboot partition name: "${partition}".`);
  }
  return trimmed;
}

function normalizeZipPath(rawPath: string, allowDir: boolean): string | null {
  if (
    rawPath.length > MAX_ENTRY_PATH_LENGTH ||
    CONTROL_CHAR_PATTERN.test(rawPath) ||
    UNSAFE_PATH_RE.test(rawPath)
  ) {
    return null;
  }
  const path = rawPath.replaceAll("\\", "/");
  const body = path.endsWith("/") ? path.slice(0, -1) : path;
  const hasInvalidSegment = body
    .split("/")
    .some((segment) => !segment || segment === "." || segment === "..");
  if (!body || path.startsWith("/") || (path.endsWith("/") && !allowDir) || hasInvalidSegment) {
    return null;
  }
  return path;
}

export function indexPackageEntries(
  entries: readonly ZipEntryRecord[],
): Map<string, ZipEntryRecord> {
  const byPath = new Map<string, ZipEntryRecord>();
  for (const entry of entries) {
    const path = normalizeZipPath(entry.filename, true);
    const hasData = entry.uncompressedSize > 0 || entry.compressedSize > 0;
    if (!path || (path.endsWith("/") && hasData)) {
      throw new Error(`Unsafe ZIP entry path: "${entry.filename}".`);
    }
    if (!path.endsWith("/")) {
      const key = path.toLowerCase();
      if (byPath.has(key)) {
        throw new Error(`Duplicate ZIP entry path: "${path}".`);
      }
      byPath.set(key, entry);
    }
  }
  return byPath;
}

export function findPackageEntry(
  byPath: ReadonlyMap<string, ZipEntryRecord>,
  rawName: string,
): ZipEntryRecord | null {
  const path = normalizeZipPath(rawName.trim(), false);
  if (!path) {
    throw new Error(`Unsafe update package filename: "${rawName}".`);
  }
  const lower = path.toLowerCase();
  if (byPath.has(lower) || lower.includes("/")) {
    return byPath.get(lower) ?? null;
  }
  const hits = [...byPath.entries()].filter(([entryPath]) => entryPath.endsWith(`/${lower}`));
  if (hits.length > 1) {
    throw new Error(`Ambiguous duplicate ZIP entry for "${rawName}".`);
  }
  return hits[0]?.[1] ?? null;
}

export function resolveSlotPolicy(
  task: Extract<FastbootInfoTask, { kind: "flash" }>,
  info: LiveDeviceInfo,
): SlotFlashPolicy | null {
  if (!task.slotOther) {
    return "active";
  }
  if (!Number.isSafeInteger(info.slotCount) || info.slotCount < 2 || !info.currentSlot) {
    return null;
  }
  return info.currentSlot === "a" ? "b" : "a";
}

function normalizeInfoVar(rawVar: string): string {
  const lower = rawVar.trim().toLowerCase();
  const name = lower === "board" ? "product" : lower;
  const hasReservedPrefix =
    name.startsWith(REJECT_PREFIX) || name.startsWith(REQUIRE_FOR_PRODUCT_PREFIX);
  if (!SAFE_VAR_RE.test(name) || FORBIDDEN_KEYS.has(name) || hasReservedPrefix) {
    throw new Error(`Unsafe android-info.txt variable: "${rawVar}".`);
  }
  return name;
}

async function hasPartition(part: string, readVar: FastbootVarReader): Promise<boolean> {
  const safe = assertSafePartition(part);
  if ((await readVar(`has-slot:${safe}`))?.trim().toLowerCase() === "yes") {
    return true;
  }
  for (const prefix of ["partition-type:", "partition-size:", "is-logical:"]) {
    const value = await readVar(`${prefix}${safe}`);
    if (value !== null && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

async function validateRequiredVar(
  varKey: string,
  expected: readonly string[],
  readVar: FastbootVarReader,
): Promise<void> {
  if (expected.length === 0) {
    throw new Error(`android-info.txt has unsatisfiable requirement for "${varKey}".`);
  }
  if (varKey === "partition-exists") {
    for (const part of expected) {
      if (!(await hasPartition(part, readVar))) {
        throw new Error(`android-info.txt requires missing partition "${part}".`);
      }
    }
    return;
  }
  const live = await readVar(varKey);
  const allowsEmpty = live === null && expected.some((item) => item.trim() === "");
  const matched = live !== null && expected.some((item) => matchesVarValue(varKey, item, live));
  if (!allowsEmpty && !matched) {
    throw new Error(`android-info.txt mismatch for ${varKey}: got "${live ?? "missing"}".`);
  }
}

async function checkSingleRequirement(
  key: string,
  values: readonly string[],
  readVar: FastbootVarReader,
): Promise<void> {
  const normalizedKey = key.trim().toLowerCase();
  if (normalizedKey.startsWith(REJECT_PREFIX)) {
    const varKey = normalizeInfoVar(normalizedKey.slice(REJECT_PREFIX.length));
    if (values.length === 0) {
      throw new Error(`android-info.txt has unsatisfiable reject rule for "${varKey}".`);
    }
    const live = await readVar(varKey);
    if (live === null) {
      throw new Error(`android-info.txt cannot verify reject rule for missing ${varKey}.`);
    }
    if (values.some((item) => matchesVarValue(varKey, item, live))) {
      throw new Error(`android-info.txt rejects ${varKey}="${live}".`);
    }
    return;
  }
  if (normalizedKey.startsWith(REQUIRE_FOR_PRODUCT_PREFIX)) {
    const rest = normalizedKey.slice(REQUIRE_FOR_PRODUCT_PREFIX.length);
    const separator = rest.indexOf(":");
    const targetProduct = separator > 0 ? rest.slice(0, separator).trim() : "";
    const targetVar = separator > 0 ? rest.slice(separator + 1).trim() : "";
    if (!targetProduct || !targetVar) {
      throw new Error(`Invalid android-info.txt requirement key: "${key}".`);
    }
    const normalizedTargetVar = normalizeInfoVar(targetVar);
    const liveProduct = (await readVar("product"))?.trim().toLowerCase() ?? "";
    if (liveProduct === targetProduct) {
      await validateRequiredVar(normalizedTargetVar, values, readVar);
    }
    return;
  }
  await validateRequiredVar(normalizeInfoVar(normalizedKey), values, readVar);
}

export async function checkAndroidInfoRequirements(
  requirements: Readonly<Record<string, string[]>>,
  readVar: FastbootVarReader,
  signal?: AbortSignal,
): Promise<void> {
  const cache = new Map<string, string | null>();
  const readCached: FastbootVarReader = async (name) => {
    assertNotAborted(signal);
    if (!cache.has(name)) {
      const value = await readVar(name);
      assertNotAborted(signal);
      cache.set(name, value);
    }
    return cache.get(name) ?? null;
  };
  for (const key of Object.keys(requirements)) {
    assertNotAborted(signal);
    if (!Object.hasOwn(requirements, key) || FORBIDDEN_KEYS.has(key.trim().toLowerCase())) {
      continue;
    }
    await checkSingleRequirement(key, requirements[key], readCached);
  }
}

function fallbackRank(partition: string): number {
  const part = stripSlotSuffix(partition);
  if (WIPE_PARTITIONS.has(part)) {
    return WIPE_RANK;
  }
  const logicalIndex = LOGICAL_ORDER.indexOf(part);
  if (logicalIndex >= 0) {
    return LOGICAL_RANK_BASE + logicalIndex;
  }
  const physicalIndex = PHYSICAL_ORDER.indexOf(part);
  return physicalIndex >= 0 ? physicalIndex : UNKNOWN_PHYSICAL_RANK;
}

function toFallbackEntry(stem: string, filename: string): FallbackEntry {
  const lower = stripSlotSuffix(stem);
  const slotOther = Object.hasOwn(SECONDARY_PARTITIONS, lower);
  const partition = slotOther ? SECONDARY_PARTITIONS[lower] : stem;
  return { stem, partition, filename, slotOther, rank: fallbackRank(partition) };
}

function collectFallbackPaths(byPath: ReadonlyMap<string, ZipEntryRecord>): Map<string, string> {
  const paths = new Map<string, string>();
  for (const path of byPath.keys()) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (base.endsWith(".img")) {
      const stem = assertSafePartition(base.slice(0, -4));
      if (paths.has(stem)) {
        throw new Error(`Duplicate partition image "${stem}" in update package ZIP.`);
      }
      paths.set(stem, path);
    }
  }
  return paths;
}

export function buildFallbackTasks(
  byPath: ReadonlyMap<string, ZipEntryRecord>,
  info: LiveDeviceInfo,
): FastbootInfoTask[] {
  const paths = collectFallbackPaths(byPath);
  const entries = [...paths.entries()]
    .filter(([stem]) => stem !== "super_empty")
    .map(([stem, filename]) => toFallbackEntry(stem, filename))
    .sort(
      (left, right) =>
        left.rank - right.rank ||
        Number(left.slotOther) - Number(right.slotOther) ||
        left.stem.localeCompare(right.stem),
    );
  const toFlash = (entry: FallbackEntry): FastbootInfoTask => ({
    kind: "flash",
    partition: entry.partition,
    filename: entry.filename,
    slotOther: entry.slotOther,
    applyVbmeta: false,
    ifWipe: entry.rank >= WIPE_RANK,
  });
  const tasks = entries.filter((entry) => entry.rank < LOGICAL_RANK_BASE).map(toFlash);
  const remaining = entries.filter((entry) => entry.rank >= LOGICAL_RANK_BASE);
  const hasSuper = paths.has("super_empty");
  const hasLogical = remaining.some((entry) => entry.rank < WIPE_RANK);
  const needsFastbootd = hasSuper || (hasLogical && info.hasDynamicPartitions !== false);
  if (needsFastbootd && (tasks.length > 0 || !info.isUserspace)) {
    tasks.push({ kind: "reboot", target: "fastboot", ifWipe: false });
  }
  if (hasSuper) {
    tasks.push({ kind: "update-super", ifWipe: false });
  }
  return tasks.concat(remaining.map(toFlash));
}

export function validateFastbootTasks(
  tasks: readonly FastbootInfoTask[],
  byPath: ReadonlyMap<string, ZipEntryRecord>,
  shouldWipe: boolean,
  info: LiveDeviceInfo,
): void {
  let flashedLogical = false;
  for (const task of tasks) {
    const active = !task.ifWipe || shouldWipe;
    if (task.kind === "erase") {
      assertSafePartition(task.partition);
    } else if (task.kind === "update-super" && active && flashedLogical) {
      throw new Error("fastboot-info.txt schedules update-super after logical partition flash.");
    } else if (task.kind === "flash") {
      const partition = assertSafePartition(task.partition);
      const entry = findPackageEntry(byPath, task.filename);
      const willFlash = active && resolveSlotPolicy(task, info) !== null;
      flashedLogical = flashedLogical || (willFlash && isLogicalPartition(partition));
      if (willFlash && !entry) {
        throw new Error(`Update package ZIP is missing "${task.filename}" for "${partition}".`);
      }
    }
  }
}

function assertValidDeflateLimit(maxDeflateBytes: number): void {
  if (!Number.isSafeInteger(maxDeflateBytes) || maxDeflateBytes < 0) {
    throw new RangeError(`Invalid maxDeflateBytes limit: ${maxDeflateBytes}.`);
  }
}

export function resolveEntryExtractionLimit(
  entry: ZipEntryRecord,
  maxDeflateBytes = MAX_FASTBOOT_DEFLATE_BYTES,
): number | undefined {
  assertValidDeflateLimit(maxDeflateBytes);
  return entry.compressionMethod === ZIP_METHOD_DEFLATE ? maxDeflateBytes : undefined;
}

function assertEntryExtractable(
  entry: ZipEntryRecord,
  maxDeflateBytes: number,
): void {
  if (
    entry.compressionMethod !== ZIP_METHOD_STORE &&
    entry.compressionMethod !== ZIP_METHOD_DEFLATE
  ) {
    throw new Error(
      `Entry "${entry.filename}" uses unsupported ZIP compression method ` +
        `${entry.compressionMethod}.`,
    );
  }
  if (
    entry.compressionMethod === ZIP_METHOD_DEFLATE &&
    entry.uncompressedSize > maxDeflateBytes
  ) {
    throw new Error(
      `Deflated entry "${entry.filename}" (${entry.uncompressedSize} B) ` +
        `exceeds ${maxDeflateBytes} B limit.`,
    );
  }
}

export function prepareActiveFastbootTasks(
  tasks: readonly FastbootInfoTask[],
  byPath: ReadonlyMap<string, ZipEntryRecord>,
  info: LiveDeviceInfo,
  shouldWipe: boolean,
  maxDeflateBytes = MAX_FASTBOOT_DEFLATE_BYTES,
): FastbootInfoTask[] {
  assertValidDeflateLimit(maxDeflateBytes);
  const active = tasks.filter((task) => !task.ifWipe || shouldWipe);
  let hasPartitionWork = false;
  for (let index = 0; index < active.length; index++) {
    const task = active[index];
    if (
      task.kind === "reboot" &&
      (task.target === "recovery" || task.target === "system") &&
      index < active.length - 1
    ) {
      throw new Error(`fastboot-info.txt schedules tasks after terminal reboot "${task.target}".`);
    }
    if (task.kind === "flash") {
      if (resolveSlotPolicy(task, info) === null) {
        continue;
      }
      const entry = findPackageEntry(byPath, task.filename);
      if (!entry) {
        throw new Error(
          `Update package ZIP is missing "${task.filename}" for "${task.partition}".`,
        );
      }
      assertEntryExtractable(entry, maxDeflateBytes);
      hasPartitionWork = true;
    } else if (task.kind === "erase") {
      hasPartitionWork = true;
    } else if (task.kind === "update-super") {
      const entry = findPackageEntry(byPath, "super_empty.img");
      if (entry) {
        assertEntryExtractable(entry, maxDeflateBytes);
        hasPartitionWork = true;
      }
    }
  }
  if (!hasPartitionWork) {
    throw new Error("Fastboot update package contains no active flashable tasks.");
  }
  return active;
}
