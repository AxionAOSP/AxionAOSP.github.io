// SPDX-License-Identifier: Apache-2.0

const FASTBOOT_INFO_MIN_VERSION = 1;
const FASTBOOT_INFO_MAX_VERSION = 1;
const REQUIRE_FOR_PRODUCT_PREFIX = "require-for-product:";
const REJECT_KEY_PREFIX = "reject:";
const PARTITION_EXISTS_VAR = "partition-exists";
const INTEGER_PATTERN = /^[0-9]+$/;
const LINE_SPLIT_PATTERN = /\r?\n/;
const WHITESPACE_SPLIT_PATTERN = /\s+/;

type FastbootRebootTarget = "bootloader" | "fastboot" | "recovery" | "system";

type ExplicitFastbootRebootTarget = Exclude<FastbootRebootTarget, "system">;

interface AndroidInfoRequirement {
  kind: "require" | "reject";
  variable: string;
  product: string | null;
  values: string[];
}

type AndroidInfoHeader = Omit<AndroidInfoRequirement, "values">;

export type FastbootInfoTask =
  | {
      kind: "flash";
      partition: string;
      filename: string;
      slotOther: boolean;
      applyVbmeta: boolean;
      ifWipe: boolean;
    }
  | {
      kind: "reboot";
      target: FastbootRebootTarget;
      ifWipe: boolean;
    }
  | {
      kind: "update-super";
      ifWipe: boolean;
    }
  | {
      kind: "erase";
      partition: string;
      ifWipe: boolean;
    };

function isReservedObjectKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function isExplicitRebootTarget(value: string): value is ExplicitFastbootRebootTarget {
  return value === "bootloader" || value === "fastboot" || value === "recovery";
}

function isSafeRelativeName(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
  }
  return true;
}

function assertSafePartition(partition: string): void {
  if (!isSafeRelativeName(partition) || partition.includes("/")) {
    throw new Error(`Invalid partition name in fastboot-info.txt: "${partition}"`);
  }
}

function assertSafeFilename(filename: string): void {
  if (!isSafeRelativeName(filename)) {
    throw new Error(`Invalid filename in fastboot-info.txt: "${filename}"`);
  }
}

function parseFlashTask(args: string[], ifWipe: boolean): FastbootInfoTask {
  let slotOther = false;
  let applyVbmeta = false;
  let partition = "";
  let filename = "";

  for (const token of args) {
    if (token === "--slot-other") {
      slotOther = true;
    } else if (token === "--apply-vbmeta") {
      applyVbmeta = true;
    } else if (token.startsWith("-")) {
      throw new Error(`Unknown flash flag in fastboot-info.txt: "${token}"`);
    } else if (partition.length === 0) {
      partition = token;
    } else if (filename.length === 0) {
      filename = token;
    } else {
      throw new Error(`Unexpected extra argument in fastboot-info.txt flash: "${token}"`);
    }
  }
  if (partition.length === 0) {
    throw new Error("Missing partition name in fastboot-info.txt flash command");
  }
  assertSafePartition(partition);
  const resolvedFilename = filename.length > 0 ? filename : `${partition}.img`;
  assertSafeFilename(resolvedFilename);
  return {
    kind: "flash", partition, filename: resolvedFilename,
    slotOther, applyVbmeta, ifWipe,
  };
}

function parseRebootTask(args: string[], ifWipe: boolean): FastbootInfoTask {
  if (args.length === 0) {
    return { kind: "reboot", target: "system", ifWipe };
  }
  if (args.length > 1) {
    throw new Error(
      `Unexpected extra arguments in fastboot-info.txt reboot: ${args.join(" ")}`
    );
  }
  const rawTarget = args[0];
  if (!isExplicitRebootTarget(rawTarget)) {
    throw new Error(`Unsupported reboot target in fastboot-info.txt: "${rawTarget}"`);
  }
  return { kind: "reboot", target: rawTarget, ifWipe };
}

function parseFastbootInfoCommand(tokens: string[], ifWipe: boolean): FastbootInfoTask {
  const [command, ...args] = tokens;
  if (command === "flash") {
    return parseFlashTask(args, ifWipe);
  }
  if (command === "reboot") {
    return parseRebootTask(args, ifWipe);
  }
  if (command === "update-super") {
    if (args.length !== 0) {
      throw new Error(`Unexpected arguments for update-super: ${args.join(" ")}`);
    }
    return { kind: "update-super", ifWipe };
  }
  if (command === "erase") {
    if (args.length !== 1 || args[0].startsWith("-")) {
      throw new Error(`Expected one partition name for erase, got: ${args.join(" ")}`);
    }
    assertSafePartition(args[0]);
    return { kind: "erase", partition: args[0], ifWipe };
  }
  throw new Error(`Unknown fastboot-info.txt command: "${command}"`);
}

function validateFastbootInfoVersion(tokens: string[]): void {
  if (tokens.length !== 2 || !INTEGER_PATTERN.test(tokens[1])) {
    throw new Error(`Invalid fastboot-info.txt version line: "${tokens.join(" ")}"`);
  }
  const version = Number.parseInt(tokens[1], 10);
  const inRange = version >= FASTBOOT_INFO_MIN_VERSION && version <= FASTBOOT_INFO_MAX_VERSION;
  if (!Number.isSafeInteger(version) || !inRange) {
    throw new Error(`Unsupported fastboot-info.txt version: ${tokens[1]}`);
  }
}

export function parseFastbootInfo(text: string): FastbootInfoTask[] {
  const tasks: FastbootInfoTask[] = [];
  for (const rawLine of text.split(LINE_SPLIT_PATTERN)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const tokens = trimmed.split(WHITESPACE_SPLIT_PATTERN);
    if (tokens[0] === "version") {
      validateFastbootInfoVersion(tokens);
      continue;
    }
    if (tokens[0] === "if-wipe") {
      if (tokens.length < 2) {
        throw new Error("Missing subcommand after if-wipe in fastboot-info.txt");
      }
      tasks.push(parseFastbootInfoCommand(tokens.slice(1), true));
      continue;
    }
    tasks.push(parseFastbootInfoCommand(tokens, false));
  }
  return tasks;
}

function buildRequirementHeader(
  kind: "require" | "reject",
  rawVariable: string,
  product: string | null
): AndroidInfoHeader | null {
  const lowerVariable = rawVariable.toLowerCase();
  const variable = lowerVariable === "board" ? "product" : lowerVariable;
  const hasReservedPrefix =
    variable.startsWith(REJECT_KEY_PREFIX) ||
    variable.startsWith(REQUIRE_FOR_PRODUCT_PREFIX);
  const hasInvalidProduct =
    product !== null && (isReservedObjectKey(product) || product.includes(":"));
  if (isReservedObjectKey(variable) || hasReservedPrefix || hasInvalidProduct) {
    return null;
  }
  return { kind, variable, product };
}

function parseProductScopedHeader(leftSide: string): AndroidInfoHeader | null {
  const remainder = leftSide.slice(REQUIRE_FOR_PRODUCT_PREFIX.length).trim();
  if (remainder.length === 0) {
    return null;
  }
  const tokens = remainder.split(WHITESPACE_SPLIT_PATTERN);
  if (tokens.length !== 2) {
    return null;
  }
  return buildRequirementHeader("require", tokens[1], tokens[0].toLowerCase());
}

function parseAndroidInfoHeader(leftSide: string): AndroidInfoHeader | null {
  if (leftSide.startsWith(REQUIRE_FOR_PRODUCT_PREFIX)) {
    return parseProductScopedHeader(leftSide);
  }
  const tokens = leftSide.split(WHITESPACE_SPLIT_PATTERN);
  if (tokens.length === 1) {
    return buildRequirementHeader("require", tokens[0], null);
  }
  if (tokens.length === 2 && (tokens[0] === "require" || tokens[0] === "reject")) {
    return buildRequirementHeader(tokens[0], tokens[1], null);
  }
  return null;
}

function parseRequirementValues(rightSide: string): string[] {
  const values: string[] = [];
  for (const part of rightSide.split("|")) {
    const trimmed = part.trim();
    if (!values.includes(trimmed)) {
      values.push(trimmed);
    }
  }
  return values;
}

export function parseAndroidInfoRequirements(text: string): AndroidInfoRequirement[] {
  const entries: AndroidInfoRequirement[] = [];
  for (const rawLine of text.split(LINE_SPLIT_PATTERN)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex <= 0) {
      continue;
    }
    const leftSide = trimmed.slice(0, equalsIndex).trim();
    const header = leftSide.length > 0 ? parseAndroidInfoHeader(leftSide) : null;
    if (header === null) {
      continue;
    }
    entries.push({ ...header, values: parseRequirementValues(trimmed.slice(equalsIndex + 1)) });
  }
  return entries;
}

function formatFlatAndroidInfoKey(entry: AndroidInfoRequirement): string {
  if (entry.kind === "reject") {
    return `${REJECT_KEY_PREFIX}${entry.variable}`;
  }
  if (entry.product !== null) {
    return `${REQUIRE_FOR_PRODUCT_PREFIX}${entry.product}:${entry.variable}`;
  }
  return entry.variable;
}

function mergeRequirementValues(
  target: Record<string, string[]>,
  key: string,
  values: string[],
  mode: "union" | "intersect"
): void {
  if (isReservedObjectKey(key)) {
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(target, key)) {
    target[key] = [...values];
    return;
  }
  if (mode === "union") {
    const existing = target[key];
    for (const value of values) {
      if (!existing.includes(value)) {
        existing.push(value);
      }
    }
    return;
  }
  const allowed = new Set<string>(values);
  target[key] = target[key].filter((value) => allowed.has(value));
}

export function parseAndroidInfo(text: string): Record<string, string[]> {
  const requirements: Record<string, string[]> = {};
  for (const entry of parseAndroidInfoRequirements(text)) {
    const key = formatFlatAndroidInfoKey(entry);
    const isUnion = entry.kind === "reject" || entry.variable === PARTITION_EXISTS_VAR;
    mergeRequirementValues(requirements, key, entry.values, isUnion ? "union" : "intersect");
  }
  return requirements;
}
