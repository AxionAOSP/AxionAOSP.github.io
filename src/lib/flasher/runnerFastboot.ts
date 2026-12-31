// SPDX-License-Identifier: Apache-2.0
import { parseAndroidInfo, parseFastbootInfo, type FastbootInfoTask } from "./fastbootMetadata";
import { parseVarBool } from "./fastbootTopology";
import {
  assertSafePartition, buildFallbackTasks, checkAndroidInfoRequirements, findPackageEntry,
  indexPackageEntries, isLogicalPartition, prepareActiveFastbootTasks,
  resolveEntryExtractionLimit, resolveSlotPolicy, stripSlotSuffix, validateFastbootTasks,
} from "./runnerFastbootPlan";
import type {
  FlashPlan, FlashStep, LiveDeviceInfo, LogEntry, SlotFlashPolicy, TransferProgress,
  UsbConnectionMode,
} from "./types";
import { assertNotAborted } from "./usbDevice";
import type {
  ConnectedUsbSession, FastbootTransferOptions, FastbootWebUsbClient,
} from "./webusbTransport";
import {
  readZipDirectory, readZipEntryBlob, readZipEntryBytes, type ZipEntryRecord,
} from "./zipReader";

const FASTBOOT_MODES: UsbConnectionMode[] = ["fastboot", "fastbootd"];
const MAX_METADATA_BYTES = 1024 * 1024;
const SUPER_PARTITION = "super";
const textDecoder = new TextDecoder();

type ActiveFastbootSession = ConnectedUsbSession & { fastboot: FastbootWebUsbClient };

export interface FastbootStepContext {
  plan: FlashPlan;
  signal: AbortSignal;
  wipeData?: boolean;
  onProgress: (progress: TransferProgress | null) => void;
  onLog: (level: LogEntry["level"], message: string) => void;
  onDeviceChanged: (info: LiveDeviceInfo | null) => void;
  ensureSessionMode: (step: FlashStep, modes: UsbConnectionMode[]) => Promise<ConnectedUsbSession>;
  closeAndClearSession: () => Promise<void>;
  resolveStepBlob: (step: FlashStep) => Promise<Blob>;
  markRebooted: () => void;
}

type UpdatePackageContext = {
  zipBlob: Blob;
  byPath: Map<string, ZipEntryRecord>;
  shouldWipe: boolean;
};
type PartitionVarQuery = {
  session: ActiveFastbootSession;
  varPrefix: string;
  partition: string;
  slot: "a" | "b" | null;
  bareFirst?: boolean;
  signal: AbortSignal;
};
type PartitionVarMatch = {
  name: string;
  value: string;
};
type EnsurePartitionSessionInput = {
  ctx: FastbootStepContext;
  step: FlashStep;
  base: ActiveFastbootSession;
  partition: string;
  slotPolicy: SlotFlashPolicy | null;
  reason: string;
};

function isActiveFastbootSession(session: ConnectedUsbSession): session is ActiveFastbootSession {
  return Boolean(session.fastboot);
}

async function requireSession(
  ctx: FastbootStepContext, step: FlashStep, modes: UsbConnectionMode[], reason: string) {
  assertNotAborted(ctx.signal);
  const session = await ctx.ensureSessionMode(step, modes);
  assertNotAborted(ctx.signal);
  if (!isActiveFastbootSession(session)) {
    throw new Error(`Fastboot transport is unavailable for ${reason}.`);
  }
  return session;
}

async function rebootTerminal(
  ctx: FastbootStepContext, session: ActiveFastbootSession,
  target: "bootloader" | "fastboot" | "recovery" | "system"): Promise<void> {
  assertNotAborted(ctx.signal);
  await session.fastboot.reboot(target, ctx.signal);
  await ctx.closeAndClearSession();
  ctx.markRebooted();
  assertNotAborted(ctx.signal);
}

async function rebootToFastbootMode(
  ctx: FastbootStepContext, step: FlashStep, session: ActiveFastbootSession,
  target: "fastboot" | "bootloader"): Promise<ActiveFastbootSession> {
  await rebootTerminal(ctx, session, target);
  const wantUserspace = target === "fastboot";
  const mode: UsbConnectionMode = wantUserspace ? "fastbootd" : "fastboot";
  const next = await requireSession(ctx, step, [mode], `reboot ${target}`);
  if (next.info.isUserspace !== wantUserspace) {
    const label = wantUserspace ? "Userspace fastbootd" : "Bootloader fastboot";
    throw new Error(`${label} session is unavailable after reboot.`);
  }
  return next;
}

async function runWithProgress(
  ctx: FastbootStepContext, action: (opts: FastbootTransferOptions) => Promise<void>) {
  assertNotAborted(ctx.signal);
  try {
    await action({ onProgress: ctx.onProgress, signal: ctx.signal });
  } finally {
    ctx.onProgress(null);
  }
}

export async function ensureFastbootdSession(
  ctx: FastbootStepContext, step: FlashStep, reason: string): Promise<ActiveFastbootSession> {
  const session = await requireSession(ctx, step, FASTBOOT_MODES, reason);
  if (session.info.isUserspace) {
    return session;
  }
  ctx.onLog("info", `Rebooting into userspace fastbootd for ${reason}...`);
  return rebootToFastbootMode(ctx, step, session, "fastboot");
}

async function readPartitionVar(query: PartitionVarQuery): Promise<PartitionVarMatch | null> {
  const { session, varPrefix, partition, slot, bareFirst, signal } = query;
  let names = [partition];
  if (slot && stripSlotSuffix(partition) === partition.toLowerCase()) {
    names = bareFirst ? [partition, `${partition}_${slot}`] : [`${partition}_${slot}`, partition];
  }
  for (const name of names) {
    assertNotAborted(signal);
    const value = await session.fastboot.getVar(`${varPrefix}:${name}`, signal);
    assertNotAborted(signal);
    if (value !== null) {
      return { name, value };
    }
  }
  return null;
}

async function ensureSessionForPartition(opts: EnsurePartitionSessionInput) {
  const { ctx, step, base, partition, slotPolicy, reason } = opts;
  if (base.info.isUserspace || base.info.hasDynamicPartitions === false) {
    return base;
  }
  let logical = isLogicalPartition(partition);
  if (!logical) {
    let slot: "a" | "b" | null = slotPolicy === "none" ? null : base.info.currentSlot;
    if (slotPolicy === "a" || slotPolicy === "b") {
      slot = slotPolicy;
    }
    const matched = await readPartitionVar({
      session: base, varPrefix: "is-logical", partition, slot, signal: ctx.signal,
    });
    logical = parseVarBool(matched?.value) === true;
  }
  return logical ? ensureFastbootdSession(ctx, step, reason) : base;
}

export async function runFastbootFlashStep(
  ctx: FastbootStepContext, step: FlashStep): Promise<void> {
  assertNotAborted(ctx.signal);
  if (!step.partition) {
    throw new Error(`Missing partition target for step "${step.title}".`);
  }
  const partition = assertSafePartition(step.partition);
  const blob = await ctx.resolveStepBlob(step);
  assertNotAborted(ctx.signal);
  const modes = step.requiredUsbMode?.length ? step.requiredUsbMode : FASTBOOT_MODES;
  const reason = `flashing ${partition}`;
  const slotPolicy = step.slotPolicy ?? "active";
  const base = modes.includes("fastbootd") && !modes.includes("fastboot")
    ? await ensureFastbootdSession(ctx, step, reason)
    : await requireSession(ctx, step, modes, "partition flashing");
  const session = await ensureSessionForPartition({
    ctx, step, base, partition, slotPolicy, reason,
  });
  await runWithProgress(ctx, (opts) =>
    session.fastboot.flashPartition(partition, blob, slotPolicy, session.info, opts));
}

export async function runCancelSnapshotStep(
  ctx: FastbootStepContext, step: FlashStep): Promise<void> {
  const session = await requireSession(ctx, step, FASTBOOT_MODES, "snapshot cancellation");
  await session.fastboot.cancelSnapshotUpdate(ctx.signal);
  assertNotAborted(ctx.signal);
  const updated = await session.fastboot.probeDevice(ctx.signal);
  session.info = updated;
  ctx.onDeviceChanged(updated);
}

export async function runFastbootWipeSuperStep(
  ctx: FastbootStepContext, step: FlashStep): Promise<void> {
  assertNotAborted(ctx.signal);
  const blob = await ctx.resolveStepBlob(step);
  assertNotAborted(ctx.signal);
  const session = await ensureFastbootdSession(ctx, step, "wipe-super");
  const superName = assertSafePartition(session.info.superPartitionName || SUPER_PARTITION);
  await runWithProgress(ctx, (opts) => session.fastboot.wipeSuper(blob, superName, opts));
}

async function runUpdateFlashTask(
  ctx: FastbootStepContext, step: FlashStep, pkg: UpdatePackageContext,
  task: Extract<FastbootInfoTask, { kind: "flash" }>): Promise<void> {
  const partition = assertSafePartition(task.partition);
  const base = await requireSession(ctx, step, FASTBOOT_MODES, "partition flashing");
  const slotPolicy = resolveSlotPolicy(task, base.info);
  if (slotPolicy === null) {
    ctx.onLog("info", `Skipping --slot-other "${partition}" on non-A/B device.`);
    return;
  }
  const entry = findPackageEntry(pkg.byPath, task.filename);
  if (!entry) {
    throw new Error(`Update package ZIP is missing "${task.filename}" for "${partition}".`);
  }
  const reason = `flashing ${partition}`;
  const session = await ensureSessionForPartition({
    ctx, step, base, partition, slotPolicy, reason,
  });
  const blob = await readZipEntryBlob(pkg.zipBlob, entry, resolveEntryExtractionLimit(entry));
  assertNotAborted(ctx.signal);
  await runWithProgress(ctx, (opts) =>
    session.fastboot.flashPartition(partition, blob, slotPolicy, session.info, opts));
}

async function runUpdateEraseTask(ctx: FastbootStepContext, step: FlashStep, part: string) {
  const partition = assertSafePartition(part);
  const reason = `erasing ${partition}`;
  const base = await requireSession(ctx, step, FASTBOOT_MODES, reason);
  const session = await ensureSessionForPartition({
    ctx, step, base, partition, slotPolicy: "active", reason,
  });
  const matched = await readPartitionVar({
    session, varPrefix: "partition-type", partition, slot: session.info.currentSlot,
    bareFirst: true, signal: ctx.signal,
  });
  if (!matched) {
    ctx.onLog("info", `Partition "${partition}" is absent; skipping erase.`);
    return;
  }
  await session.fastboot.erasePartition(matched.name, ctx.signal);
}

async function executeFastbootInfoTask(
  ctx: FastbootStepContext, step: FlashStep, pkg: UpdatePackageContext, task: FastbootInfoTask) {
  assertNotAborted(ctx.signal);
  if (task.kind === "reboot") {
    if (task.target === "fastboot") {
      await ensureFastbootdSession(ctx, step, "reboot fastboot");
      return;
    }
    const session = await requireSession(ctx, step, FASTBOOT_MODES, `reboot ${task.target}`);
    ctx.onLog("info", `Rebooting device to ${task.target}...`);
    await (task.target === "bootloader"
      ? rebootToFastbootMode(ctx, step, session, "bootloader")
      : rebootTerminal(ctx, session, task.target));
  } else if (task.kind === "update-super") {
    const entry = findPackageEntry(pkg.byPath, "super_empty.img");
    if (!entry) {
      ctx.onLog("info", "Update package has no super_empty.img; skipping update-super task.");
      return;
    }
    const session = await ensureFastbootdSession(ctx, step, "update-super");
    const blob = await readZipEntryBlob(pkg.zipBlob, entry, resolveEntryExtractionLimit(entry));
    assertNotAborted(ctx.signal);
    const superName = assertSafePartition(session.info.superPartitionName || SUPER_PARTITION);
    await runWithProgress(ctx, (opts) =>
      session.fastboot.updateSuper(blob, superName, pkg.shouldWipe, opts));
  } else if (task.kind === "erase") {
    await runUpdateEraseTask(ctx, step, task.partition);
  } else {
    await runUpdateFlashTask(ctx, step, pkg, task);
  }
}

export async function runFastbootUpdatePackageStep(
  ctx: FastbootStepContext, step: FlashStep): Promise<void> {
  assertNotAborted(ctx.signal);
  const zipBlob = await ctx.resolveStepBlob(step);
  assertNotAborted(ctx.signal);
  const byPath = indexPackageEntries(await readZipDirectory(zipBlob));
  const session = await requireSession(ctx, step, FASTBOOT_MODES, "update package");
  const readMeta = async (entry: ZipEntryRecord) =>
    textDecoder.decode(await readZipEntryBytes(zipBlob, entry, MAX_METADATA_BYTES));
  const androidEntry = findPackageEntry(byPath, "android-info.txt");
  if (androidEntry) {
    const reqs = parseAndroidInfo(await readMeta(androidEntry));
    await checkAndroidInfoRequirements(
      reqs, (name) => session.fastboot.getVar(name, ctx.signal), ctx.signal);
    ctx.onLog("info", "Verified android-info.txt device requirements.");
  }
  const shouldWipe = ctx.wipeData ?? ctx.plan.mode === "clean";
  const infoEntry = findPackageEntry(byPath, "fastboot-info.txt");
  const tasks = infoEntry
    ? parseFastbootInfo(await readMeta(infoEntry)) : buildFallbackTasks(byPath, session.info);
  validateFastbootTasks(tasks, byPath, shouldWipe, session.info);
  const activeTasks = prepareActiveFastbootTasks(tasks, byPath, session.info, shouldWipe);
  if (!infoEntry) {
    ctx.onLog("info", "fastboot-info.txt absent; using fallback partition flash order.");
  }
  const pkg: UpdatePackageContext = { zipBlob, byPath, shouldWipe };
  for (const task of activeTasks) {
    assertNotAborted(ctx.signal);
    await executeFastbootInfoTask(ctx, step, pkg, task);
  }
}
