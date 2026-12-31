// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32 } from "node:zlib";
import { buildLiveDeviceInfoFromProps } from "./adbProps";
import {
  ensureFastbootdSession, runCancelSnapshotStep, runFastbootFlashStep,
  runFastbootUpdatePackageStep, runFastbootWipeSuperStep, type FastbootStepContext,
} from "./runnerFastboot";
import { MAX_FASTBOOT_DEFLATE_BYTES, ZIP_METHOD_DEFLATE } from "./runnerFastbootPlan";
import type {
  FlashMode, FlashPlan, FlashStep, LiveDeviceInfo, SlotFlashPolicy, TransferProgress,
} from "./types";
import {
  FastbootWebUsbClient, type ConnectedUsbSession, type FastbootTransferOptions,
} from "./webusbTransport";

const textEncoder = new TextEncoder();
const BASE_STEP: FlashStep = { id: "s1", type: "fastboot-updatepackage", title: "P", detail: "P" };
const PROGRESS_SAMPLE: TransferProgress = {
  phase: "Sending", transferredBytes: 4, totalBytes: 8, percent: 50, bytesPerSecond: 1000,
};
const BASE_PLAN: FlashPlan = {
  deviceCodename: "cheetah", mode: "local-package", topology: "ab-vab", issues: [], steps: [],
  cliCommands: [], requiresDestructiveConfirm: false, destructiveSummary: null,
};
const BASE_PROPS = { "ro.product.device": "cheetah", "ro.boot.dynamic_partitions": "true" };
const AB_PROPS = { ...BASE_PROPS, "ro.build.ab_update": "true", "ro.boot.slot_suffix": "_a" };
const BOOT_FILE = { "boot.img": "b" };
const FLASH_BOOT = "flash:boot:active:fastboot";
const FLASH_SYS = "flash:system:active:fastbootd";
const expectFb = (last: string) => ["reboot:fastboot", "mark-rebooted", last];

type ZipFileSpec = {
  data: string;
  method?: number;
  declaredSize?: number;
};
type HarnessOptions = {
  vars?: Record<string, string>;
  wipeData?: boolean;
  planMode?: FlashMode;
  signal?: AbortSignal;
  initialUserspace?: boolean;
  nonAb?: boolean;
  omitFastboot?: boolean;
  rebootUserspace?: boolean;
  onFlash?: (partition: string) => void;
};

const TEST_USB = { vendorId: 0x18d1, productId: 0x4ee0, maxDownloadBytes: 256 * 1024 * 1024 };
const ZIP_HDR = {
  localSig: 0x04034b50, cdSig: 0x02014b50, eocdSig: 0x06054b50, localSize: 30, cdSize: 46,
  eocdSize: 22, method: 8, crc: 14, compSize: 18, uncompSize: 22, nameLen: 26, metaEnd: 28,
  cdMeta: 10, cdLocal: 42, eocdDiskEntries: 8, eocdTotalEntries: 10, eocdCdSize: 12,
  eocdCdOffset: 16,
};
const noopAsync = async () => undefined;
const EMPTY_IN: USBInTransferResult = { status: "ok", data: new DataView(new ArrayBuffer(0)) };
const EMPTY_OUT: USBOutTransferResult = { bytesWritten: 0, status: "ok" };
const USB_DEVICE: USBDevice = {
  vendorId: TEST_USB.vendorId, productId: TEST_USB.productId, deviceClass: 0, deviceSubclass: 0,
  deviceProtocol: 0, manufacturerName: "Test", productName: "Device", serialNumber: "TEST001",
  configuration: null, configurations: [], opened: true, open: noopAsync, close: noopAsync,
  selectConfiguration: noopAsync, claimInterface: noopAsync, releaseInterface: noopAsync,
  selectAlternateInterface: noopAsync, clearHalt: noopAsync, reset: noopAsync,
  transferIn: async () => EMPTY_IN, transferOut: async () => EMPTY_OUT,
};

function zipFrom(files: Record<string, string | ZipFileSpec>): Blob {
  const locals: Uint8Array<ArrayBuffer>[] = [];
  const centrals: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const [rawName, rawVal] of Object.entries(files)) {
    const spec: ZipFileSpec = typeof rawVal === "string" ? { data: rawVal } : rawVal;
    const name = textEncoder.encode(rawName);
    const data = textEncoder.encode(spec.data);
    const local = new Uint8Array(ZIP_HDR.localSize + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, ZIP_HDR.localSig, true);
    lv.setUint16(ZIP_HDR.method, spec.method ?? 0, true);
    lv.setUint32(ZIP_HDR.crc, crc32(data), true);
    lv.setUint32(ZIP_HDR.compSize, data.length, true);
    lv.setUint32(ZIP_HDR.uncompSize, spec.declaredSize ?? data.length, true);
    lv.setUint16(ZIP_HDR.nameLen, name.length, true);
    local.set(name, ZIP_HDR.localSize);
    const cd = new Uint8Array(ZIP_HDR.cdSize + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, ZIP_HDR.cdSig, true);
    cd.set(local.subarray(ZIP_HDR.method, ZIP_HDR.metaEnd), ZIP_HDR.cdMeta);
    cv.setUint32(ZIP_HDR.cdLocal, offset, true);
    cd.set(name, ZIP_HDR.cdSize);
    locals.push(local, data);
    centrals.push(cd);
    offset += local.length + data.length;
  }
  const eocd = new Uint8Array(ZIP_HDR.eocdSize);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, ZIP_HDR.eocdSig, true);
  ev.setUint16(ZIP_HDR.eocdDiskEntries, centrals.length, true);
  ev.setUint16(ZIP_HDR.eocdTotalEntries, centrals.length, true);
  ev.setUint32(ZIP_HDR.eocdCdSize, centrals.reduce((sum, buf) => sum + buf.length, 0), true);
  ev.setUint32(ZIP_HDR.eocdCdOffset, offset, true);
  return new Blob([...locals, ...centrals, eocd]);
}

const infoZip = (script: string, files: Record<string, string | ZipFileSpec> = {}) =>
  zipFrom({ "fastboot-info.txt": `version 1\n${script}\n`, ...files });

class FakeFastbootClient extends FastbootWebUsbClient {
  constructor(
    private readonly options: HarnessOptions, private readonly events: string[],
    private readonly getInfo: () => LiveDeviceInfo,
    private readonly onReboot: (target: string) => void) {
    super(USB_DEVICE);
  }
  private transfer(event: string, blob: Blob, opts?: FastbootTransferOptions): void {
    assert.ok(blob.size > 0 && opts);
    opts.onProgress?.(PROGRESS_SAMPLE);
    this.events.push(`${event}:${this.getInfo().mode}`);
  }
  override async getVar(name: string, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const vars = this.options.vars ?? {};
    return Object.hasOwn(vars, name) ? vars[name] : null;
  }
  override async flashPartition(
    part: string, blob: Blob, policy: SlotFlashPolicy, info: LiveDeviceInfo,
    opts?: FastbootTransferOptions) {
    assert.equal(info.mode, this.getInfo().mode);
    this.transfer(`flash:${part}:${policy}`, blob, opts);
    this.options.onFlash?.(part);
  }
  override async updateSuper(b: Blob, n = "super", w = false, o?: FastbootTransferOptions) {
    this.transfer(`update-super:${n}:wipe=${w}`, b, o);
  }
  override async wipeSuper(b: Blob, n = "super", o?: FastbootTransferOptions) {
    this.transfer(`wipe-super:${n}`, b, o);
  }
  override async erasePartition(part: string) {
    this.events.push(`erase:${part}`);
  }
  override async cancelSnapshotUpdate() {
    this.events.push("cancel-snapshot");
  }
  override async probeDevice() {
    this.events.push("probe");
    return { ...this.getInfo(), snapshotUpdateStatus: "none" };
  }
  override async reboot(target: "bootloader" | "fastboot" | "recovery" | "system") {
    this.events.push(`reboot:${target}`);
    this.onReboot(target);
  }
}

function createHarness(blob?: Blob, options: HarnessOptions = {}) {
  const events: string[] = [];
  const progress: Array<number | null> = [];
  const changes: Array<LiveDeviceInfo | null> = [];
  const props = options.nonAb ? BASE_PROPS : AB_PROPS;
  const makeInfo = (userspace: boolean, flag = userspace): LiveDeviceInfo => ({
    ...buildLiveDeviceInfoFromProps(userspace ? "fastbootd" : "fastboot", "TEST001", props),
    isUserspace: flag, maxDownloadSize: TEST_USB.maxDownloadBytes, snapshotUpdateStatus: "merging",
  });
  let closed = false;
  const fastboot = new FakeFastbootClient(options, events, () => session.info, (target) => {
    const isFb = target === "fastboot";
    session.info = makeInfo(isFb, options.rebootUserspace ?? isFb);
  });
  const session: ConnectedUsbSession = {
    kind: "fastboot", usbDevice: USB_DEVICE, ...(options.omitFastboot ? {} : { fastboot }),
    info: makeInfo(options.initialUserspace ?? false),
    get isClosed() {
      return closed;
    },
    close: async () => {
      closed = true;
    },
  };
  const ctx: FastbootStepContext = {
    plan: { ...BASE_PLAN, mode: options.planMode ?? "local-package" },
    signal: options.signal ?? new AbortController().signal, wipeData: options.wipeData,
    onProgress: (ev) => progress.push(ev ? ev.percent : null), onLog: () => undefined,
    onDeviceChanged: (next) => changes.push(next), closeAndClearSession: noopAsync,
    resolveStepBlob: async () => blob ?? new Blob([new Uint8Array([1, 2, 3, 4])]),
    markRebooted: () => events.push("mark-rebooted"),
    ensureSessionMode: async (step, modes) => {
      assert.ok(step.id.length > 0 && modes.includes(session.info.mode));
      return session;
    },
  };
  const runPkg = () => runFastbootUpdatePackageStep(ctx, BASE_STEP);
  return { ctx, events, progress, changes, session, runPkg };
}

async function runZip(zip: Blob, options?: HarnessOptions) {
  const harness = createHarness(zip, options);
  await harness.runPkg();
  return harness;
}

describe("runnerFastboot", () => {
  it("checks android-info.txt and runs fallback order when fastboot-info is absent", async () => {
    const zip = infoZip("flash boot", {
      "android-info.txt": "require board=cheetah\nrequire version-bootloader=2.0\n", ...BOOT_FILE,
    });
    const ok = await runZip(zip, { vars: { product: "cheetah", "version-bootloader": "2.0" } });
    assert.deepEqual(ok.events, [FLASH_BOOT]);
    const bad = createHarness(zip, { vars: { product: "cheetah", "version-bootloader": "1.0" } });
    await assert.rejects(bad.runPkg(), /mismatch/i);
    assert.deepEqual(bad.events, []);
    const fb = await runZip(zipFrom({ ...BOOT_FILE, "system.img": "s", "userdata.img": "u" }));
    assert.deepEqual(fb.events, [FLASH_BOOT, ...expectFb(FLASH_SYS)]);
    assert.equal(fb.progress.at(-1), null);
  });

  it("gates if-wipe on wipeData or clean plan and targets slotted erase", async () => {
    const zip = infoZip(
      "flash boot\nreboot fastboot\nupdate-super\nflash system\n" +
      "if-wipe erase absent\nif-wipe erase cache\nif-wipe erase userdata\nif-wipe flash metadata",
      { ...BOOT_FILE, "super_empty.img": "se", "system.img": "s", "metadata.img": "m" },
    );
    const vars = { "partition-type:cache_a": "ext4", "partition-type:userdata": "f2fs" };
    const head = [FLASH_BOOT, "reboot:fastboot", "mark-rebooted"];
    const keep = await runZip(zip, { wipeData: false, vars });
    assert.deepEqual(keep.events, [...head, "update-super:super:wipe=false:fastbootd", FLASH_SYS]);
    const clean = await runZip(zip, { planMode: "clean", vars });
    assert.deepEqual(clean.events, [
      ...head, "update-super:super:wipe=true:fastbootd", FLASH_SYS,
      "erase:cache_a", "erase:userdata", "flash:metadata:active:fastbootd",
    ]);
  });

  it("resets progress on abort/error, wipes super, and mutates snapshot session", async () => {
    const ctrl = new AbortController();
    const zip = zipFrom({ ...BOOT_FILE, "vbmeta.img": "v" });
    const abortRun = createHarness(zip, { signal: ctrl.signal, onFlash: () => ctrl.abort() });
    await assert.rejects(abortRun.runPkg(), { name: "AbortError" });
    assert.equal(abortRun.progress.at(-1), null);
    const failFlash = () => {
      throw new Error("USB transfer failed");
    };
    const errRun = createHarness(zip, { onFlash: failFlash });
    await assert.rejects(errRun.runPkg(), /transfer failed/);
    assert.deepEqual(errRun.progress, [50, null]);
    const wipe = createHarness();
    await runFastbootWipeSuperStep(wipe.ctx, { ...BASE_STEP, type: "fastboot-wipe-super" });
    assert.deepEqual(wipe.events, expectFb("wipe-super:super:fastbootd"));
    const cancel = createHarness();
    assert.equal(cancel.session.info.snapshotUpdateStatus, "merging");
    await runCancelSnapshotStep(cancel.ctx, { ...BASE_STEP, type: "cancel-snapshot" });
    assert.deepEqual(cancel.events, ["cancel-snapshot", "probe"]);
    assert.equal(cancel.session.info.snapshotUpdateStatus, "none");
    assert.strictEqual(cancel.changes[0], cancel.session.info);
  });

  it("handles fastbootd identity, reboot bootloader, and terminal reboot", async () => {
    const fbZip = infoZip("reboot fastboot\nupdate-super\nflash system", { "system.img": "s" });
    const fb = createHarness(fbZip, { initialUserspace: true });
    const active = await ensureFastbootdSession(fb.ctx, BASE_STEP, "check");
    assert.strictEqual(active, fb.session);
    await fb.runPkg();
    await fb.session.close();
    assert.equal(active.isClosed, true);
    assert.deepEqual(fb.events, [FLASH_SYS]);
    const badFb = createHarness(undefined, { rebootUserspace: false }).ctx;
    await assert.rejects(ensureFastbootdSession(badFb, BASE_STEP, "check"), /fastbootd/);
    const blZip = infoZip("reboot bootloader\nflash boot", BOOT_FILE);
    const blOk = await runZip(blZip, { initialUserspace: true });
    assert.deepEqual(blOk.events, ["reboot:bootloader", "mark-rebooted", FLASH_BOOT]);
    await assert.rejects(createHarness(blZip, { rebootUserspace: true }).runPkg(), /Bootloader/);
    const recOk = await runZip(infoZip("flash boot\nreboot recovery", BOOT_FILE));
    assert.deepEqual(recOk.events, [FLASH_BOOT, "reboot:recovery", "mark-rebooted"]);
    const badRec = infoZip("reboot recovery\nflash boot", BOOT_FILE);
    await assert.rejects(createHarness(badRec).runPkg(), /terminal/);
  });

  it("handles slot-other skip, OEM logical truthy vars, empty plan, and deflate cap", async () => {
    const nonAbZip = infoZip("flash --slot-other system\nflash boot", BOOT_FILE);
    const nonAb = await runZip(nonAbZip, { nonAb: true });
    assert.deepEqual(nonAb.events, [FLASH_BOOT]);
    const oemZip = infoZip("flash my_custom", { "my_custom.img": "oem" });
    const oem = await runZip(oemZip, { vars: { "is-logical:my_custom_a": "true" } });
    assert.deepEqual(oem.events, expectFb("flash:my_custom:active:fastbootd"));
    const noActive = createHarness(zipFrom({ "userdata.img": "ud" }), { wipeData: false });
    await assert.rejects(noActive.runPkg(), /no active/);
    const over = MAX_FASTBOOT_DEFLATE_BYTES + 1;
    const big: ZipFileSpec = { data: "s", method: ZIP_METHOD_DEFLATE, declaredSize: over };
    const capZip = infoZip("flash boot\nflash system", { ...BOOT_FILE, "system.img": big });
    const cap = createHarness(capZip);
    await assert.rejects(cap.runPkg(), /exceeds/);
    assert.deepEqual(cap.events, []);
  });

  it("auto-switches fastbootd for single-partition flash and validates inputs", async () => {
    const flash = (ctx: FastbootStepContext, extra: Partial<FlashStep> = {}) =>
      runFastbootFlashStep(ctx, { ...BASE_STEP, type: "fastboot-flash", ...extra });
    const exp = createHarness();
    await flash(exp.ctx, { partition: "system", requiredUsbMode: ["fastbootd"], slotPolicy: "b" });
    assert.deepEqual(exp.events, expectFb("flash:system:b:fastbootd"));
    const oem = createHarness(undefined, { vars: { "is-logical:oem": "1" } });
    await flash(oem.ctx, { partition: "oem", requiredUsbMode: ["fastboot"], slotPolicy: "none" });
    assert.deepEqual(oem.events, expectFb("flash:oem:none:fastbootd"));
    const defMode = createHarness();
    await flash(defMode.ctx, { partition: "system" });
    assert.deepEqual(defMode.events, expectFb(FLASH_SYS));
    await assert.rejects(flash(exp.ctx), /Missing/);
    await assert.rejects(flash(exp.ctx, { partition: "../b" }), /Unsafe/);
    const noFb = createHarness(undefined, { omitFastboot: true }).ctx;
    await assert.rejects(flash(noFb, { partition: "b" }), /unavailable/);
  });
});
