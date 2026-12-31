// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act, StrictMode } from "react";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { ADB_COMMAND, ADB_MAX_DATA, ADB_USB_FILTER, ADB_VERSION, decodeAdbHeader, encodeAdbPacket, type DecodedAdbHeader } from "@/lib/flasher/adbProtocol";
import { CDN_BASE_URL, OFFICIAL_DOWNLOADS_URL } from "@/lib/flasher/catalog";
import { FASTBOOT_USB_FILTER } from "@/lib/flasher/fastbootProtocol";
import type { OfficialDeviceSummary, OtaReleaseEntry } from "@/lib/flasher/types";
import { UsbInterfaceClaimError } from "@/lib/flasher/webusbTransport";
import WebFlasherWorkbenchDefault, { WebFlasherWorkbench } from "./WebFlasherWorkbench";
import { asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, TestEvent, type TestDocument, type TestHtmlElement } from "./domTestHarness";

type UsbTransfer = Pick<USBDevice, "transferOut" | "transferIn">;
type MountOptions = {
  devices?: OfficialDeviceSummary[];
  usb?: unknown;
  fetch?: (url: string) => Promise<Response>;
  strict?: boolean;
  search?: string;
};
type QueryRoot = Pick<TestDocument, "querySelector" | "querySelectorAll">;

const USB_MODES = { fastboot: FASTBOOT_USB_FILTER, adb: ADB_USB_FILTER } as const;
type UsbMode = keyof typeof USB_MODES;
const otaUrl = (f: string, c: string) => `https://example.invalid/ota/${f}/${c}.json`;
const makeDevice = (codename: string, name: string, vanilla?: boolean): OfficialDeviceSummary => ({
  codename, name, brand: "Google", status: "active", maintainer_ids: ["maint"],
  ota: vanilla ? { gms: otaUrl("GMS", codename), vanilla: otaUrl("VANILLA", codename) }
    : { gms: otaUrl("GMS", codename) },
});
const makeRelease = (code: string, id: string, filename = `axion-2.9-NOESIS-20261126-OFFICIAL-GMS-${code}.zip`): OtaReleaseEntry => ({
  datetime: 1795600000, filename, id, romtype: "OFFICIAL", size: 2147483648,
  url: `${CDN_BASE_URL}/${code}/${filename}`, version: "2.9",
});
const [CHEETAH, LYNX] = [makeDevice("cheetah", "Pixel 7 Pro", true), makeDevice("lynx", "Pixel 7a")];
const CHEETAH_RELEASE = makeRelease("cheetah", "11111111111111111111111111111111");
const LYNX_RELEASE = makeRelease("lynx", "22222222222222222222222222222222");
const CHEETAH_CDN_FILES = ["boot.img", "init_boot.img", "vendor_boot.img", "dtbo.img"]
  .map((name) => ({ name, url: `/cheetah/${name}`, date: "2026-11-26", size: 67108864 }));
const FASTBOOT_VARS: Record<string, string> = {
  product: "cheetah", unlocked: "yes", "slot-count": "2", "current-slot": "a",
  "is-userspace": "yes", "super-partition-name": "super", "max-download-size": "0x10000000",
};
const BULK_ENDPOINTS: USBEndpoint[] = [
  { endpointNumber: 1, direction: "in", type: "bulk", packetSize: 512 },
  { endpointNumber: 2, direction: "out", type: "bulk", packetSize: 512 },
];
const BUILD_TAB_LABELS = ["Clean install", "Update", "Snapshots", "Local files"] as const;
const [enc, dec] = [new TextEncoder(), new TextDecoder()];
const noopAsync = async () => undefined;
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const outOk = (b: { byteLength: number }): USBOutTransferResult => ({ bytesWritten: b.byteLength, status: "ok" });
const toBytes = (d: BufferSource) => ArrayBuffer.isView(d)
  ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
const toUsbIn = (b: Uint8Array<ArrayBuffer>): USBInTransferResult =>
  ({ status: "ok", data: new DataView(b.buffer, b.byteOffset, b.byteLength) });
const qEl = (c: Pick<TestDocument, "querySelector">, sel: string, label = sel) =>
  asHtmlElement(c.querySelector(sel), label);
const byRole = (c: Pick<TestDocument, "querySelector">, role: string) => qEl(c, `[role="${role}"]`, role);
const noRole = (c: Pick<TestDocument, "querySelector">, role: string) => assert.equal(c.querySelector(`[role="${role}"]`), null);
const sidebarOf = (doc: TestDocument) => qEl(doc, "aside", "sidebar");
const hasReboot = (dests: string[]) => dests.some((d) => d.startsWith("reboot:"));
const assertHas = (text: string, ...parts: string[]) => parts.forEach((p) => assert.ok(text.includes(p), `missing: ${p}`));
const assertLacks = (text: string, ...parts: string[]) => parts.forEach((p) => assert.equal(text.includes(p), false, `unexpected: ${p}`));
const findBtn = (c: Pick<QueryRoot, "querySelectorAll">, label: string) =>
  asHtmlElement(c.querySelectorAll("button").find((el) => el.textContent.includes(label)) ?? null, label);
const countBtns = (c: Pick<QueryRoot, "querySelectorAll">, label: string) => c.querySelectorAll("button").filter((el) => el.textContent.includes(label)).length;
const flushMicrotasks = (rounds = 24) => act(async () => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); });
const clickFlush = async (c: Pick<QueryRoot, "querySelectorAll">, label: string, rounds = 24) => {
  findBtn(c, label).click();
  await flushMicrotasks(rounds);
};
const checkAndFlush = (doc: TestDocument, rounds = 40) => clickFlush(doc, "Check device", rounds);
const disconnectAndFlush = async (fake: { emitDisconnect: () => void }) => {
  fake.emitDisconnect();
  await flushMicrotasks();
};
const fakeHost = (getDevices: () => Promise<USBDevice[]>, requestDevice: () => Promise<USBDevice>) =>
  Object.assign(new EventTarget(), { getDevices, requestDevice });
function createFastbootTransfer(commands: string[], product = "cheetah"): UsbTransfer {
  const replies: string[] = [];
  let pending = 0;
  return {
    transferOut: async (_ep, data) => {
      const bytes = toBytes(data);
      if (pending > 0) {
        if ((pending = Math.max(0, pending - bytes.byteLength)) === 0) replies.push("OKAY");
      } else {
        const cmd = dec.decode(bytes);
        commands.push(cmd);
        if (cmd.startsWith("download:")) {
          pending = Number.parseInt(cmd.slice(9), 16);
          replies.push(`DATA${cmd.slice(9)}`);
        } else {
          const k = cmd.slice(7);
          replies.push(!cmd.startsWith("getvar:") ? "OKAY" : k === "product" ? `OKAY${product}`
            : Object.hasOwn(FASTBOOT_VARS, k) ? `OKAY${FASTBOOT_VARS[k]}` : "FAILunknown");
        }
      }
      return outOk(bytes);
    },
    transferIn: async () => toUsbIn(enc.encode(replies.shift() ?? "OKAY")),
  };
}
function buildFakeUsbDevice(
  mode: UsbMode, transfer: UsbTransfer, serial: string, onForget = () => undefined
): USBDevice {
  const f = USB_MODES[mode];
  const alt: USBAlternateInterface = { alternateSetting: 0, interfaceClass: f.classCode,
    interfaceSubclass: f.subclassCode, interfaceProtocol: f.protocolCode, interfaceName: mode, endpoints: BULK_ENDPOINTS };
  const cfg: USBConfiguration = { configurationValue: 1, configurationName: "default",
    interfaces: [{ interfaceNumber: 0, alternate: alt, alternates: [alt], claimed: false }] };
  let opened = false;
  return {
    vendorId: 0x18d1, productId: 0x4ee0, deviceClass: 0, deviceSubclass: 0, deviceProtocol: 0,
    manufacturerName: "Google", productName: "Pixel 7 Pro", serialNumber: serial,
    configuration: cfg, configurations: [cfg], get opened() { return opened; },
    open: async () => void (opened = true), close: async () => void (opened = false),
    forget: async () => onForget(), reset: noopAsync, selectConfiguration: noopAsync,
    claimInterface: noopAsync, releaseInterface: noopAsync,
    selectAlternateInterface: noopAsync, clearHalt: noopAsync, ...transfer,
  };
}
function createFakeUsb(mode: UsbMode, transfer: UsbTransfer, serial = "SER1") {
  let authorized = false;
  const device = buildFakeUsbDevice(mode, transfer, serial, () => void (authorized = false));
  const usb = fakeHost(async () => (authorized ? [device] : []), async () => ((authorized = true), device));
  return { usb, emitDisconnect: () => act(() => void usb.dispatchEvent(Object.assign(new Event("disconnect"), { device }))) };
}
function createFakeFastbootUsb(product = "cheetah", serial = "SER1") {
  const commands: string[] = [];
  return { ...createFakeUsb("fastboot", createFastbootTransfer(commands, product), serial), commands };
}
function createSwitchingFastbootUsb(entries: ReadonlyArray<readonly [string, string]>) {
  const commands: string[] = [];
  const devs = entries.map(([p, s]) => buildFakeUsbDevice("fastboot", createFastbootTransfer(commands, p), s));
  let idx = 0;
  return fakeHost(async () => [], async () => devs[Math.min(idx++, devs.length - 1)]);
}
const adbPacketFrames = (cmd: number, a0: number, a1: number, data: Uint8Array<ArrayBuffer> = new Uint8Array(0)) => {
  const p = encodeAdbPacket({ command: cmd, arg0: a0, arg1: a1, data });
  return p.payload.byteLength > 0 ? [p.header, p.payload] : [p.header];
};
function createSamsungAdbUsb(codename: string, serial = "SAM1") {
  const info = `sideload:${serial}:ro.product.device=${codename};ro.product.manufacturer=samsung\0`;
  const replies = adbPacketFrames(ADB_COMMAND.CNXN, ADB_VERSION, ADB_MAX_DATA, enc.encode(info));
  return createFakeUsb("adb", {
    transferOut: async (_ep, data) => outOk(data),
    transferIn: async () => toUsbIn(replies.shift() ?? new Uint8Array(0)),
  }, serial);
}
function createAdbStreamTransfer(banner: string, getprop: string, destinations: string[]): UsbTransfer {
  const replies: Uint8Array<ArrayBuffer>[] = [];
  let [pending, nextId]: [DecodedAdbHeader | null, number] = [null, 41];
  return {
    transferOut: async (_ep, data) => {
      const bytes = toBytes(data);
      if (bytes.byteLength === 0) return outOk(bytes);
      const hdr = pending ?? decodeAdbHeader(bytes);
      if (!pending && hdr.dataLength > 0) {
        pending = hdr;
        return outOk(bytes);
      }
      const body = pending ? bytes.slice() : new Uint8Array(0);
      pending = null;
      if (hdr.command === ADB_COMMAND.CNXN) {
        replies.push(...adbPacketFrames(ADB_COMMAND.CNXN, ADB_VERSION, ADB_MAX_DATA, enc.encode(banner)));
      } else if (hdr.command === ADB_COMMAND.OPEN) {
        const dest = dec.decode(body);
        destinations.push(dest);
        const rid = nextId++;
        replies.push(...adbPacketFrames(ADB_COMMAND.OKAY, rid, hdr.arg0));
        if (dest === "shell:getprop\0") replies.push(...adbPacketFrames(ADB_COMMAND.WRTE, rid, hdr.arg0, enc.encode(getprop)));
        replies.push(...adbPacketFrames(ADB_COMMAND.CLSE, rid, hdr.arg0));
      }
      return outOk(bytes);
    },
    transferIn: async () => toUsbIn(replies.shift() ?? new Uint8Array(0)),
  };
}
function createFakeAdbUsb(codename = "cheetah", serial = "ADB1") {
  const props = [
    `ro.product.device=${codename}`, "ro.build.ab_update=true", "ro.boot.slot_suffix=_a",
    "ro.virtual_ab.enabled=true", "ro.boot.dynamic_partitions=true", "ro.boot.flash.locked=0",
  ];
  const getprop = `${props.map((e) => `[${e.replace("=", "]: [")}]`).join("\n")}\n`;
  const destinations: string[] = [];
  return { ...createFakeUsb("adb", createAdbStreamTransfer(`device:${serial}:${props.join(";")}\0`, getprop, destinations), serial), destinations };
}
const makeFetch = (cheetahOta?: Promise<Response>) => async (url: string) =>
  url.includes("/ota/GMS/lynx.json") ? jsonRes({ response: [LYNX_RELEASE] })
    : url.includes("/ota/GMS/cheetah.json") ? (cheetahOta ?? jsonRes({ response: [CHEETAH_RELEASE] }))
      : url.includes("/api/list/cheetah") ? jsonRes({ files: CHEETAH_CDN_FILES }) : jsonRes({ files: [] });
const cheetahFetch = makeFetch();
const cheetahOpts = (usb: unknown, extra: Partial<MountOptions> = {}): MountOptions =>
  ({ devices: [CHEETAH, LYNX], usb, fetch: cheetahFetch, ...extra });
async function withWorkbench<T>(opts: MountOptions, run: (doc: TestDocument) => Promise<T>) {
  const saved: ReadonlyArray<readonly [object, string, PropertyDescriptor | undefined]> = [
    [globalThis, "fetch", Object.getOwnPropertyDescriptor(globalThis, "fetch")],
    [navigator, "usb", Object.getOwnPropertyDescriptor(navigator, "usb")],
  ];
  const fetchFn = opts.fetch ?? (async () => jsonRes({ files: [] }));
  const stub = (i: string | URL | Request) =>
    fetchFn(typeof i === "string" ? i : i instanceof URL ? i.href : i.url);
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: stub });
  Object.defineProperty(navigator, "usb", { configurable: true, writable: true, value: opts.usb });
  try {
    const { document, root } = installTestDom();
    const baseUi = <WebFlasherWorkbench initialDevices={opts.devices ?? [CHEETAH]} />;
    const ui = opts.search === undefined ? baseUi
      : <SearchParamsContext.Provider value={new URLSearchParams(opts.search)}>{baseUi}</SearchParamsContext.Provider>;
    renderInAct(root, opts.strict ? <StrictMode>{ui}</StrictMode> : ui);
    return await run(document);
  } finally {
    cleanupActiveTestDom();
    for (const [t, k, d] of saved) void (d ? Object.defineProperty(t, k, d) : Reflect.deleteProperty(t, k));
  }
}
const assertTabsDisabled = (doc: TestDocument, expected: boolean) => BUILD_TAB_LABELS.forEach((l) => assert.equal(findBtn(doc, l).disabled, expected));
function assertDisconnectedSidebar(doc: TestDocument, title = "Pixel 7 Pro"): TestHtmlElement {
  const sidebar = sidebarOf(doc);
  assert.equal(qEl(sidebar, "h2", "sidebar title").textContent, title);
  assert.ok(sidebar.textContent.includes("Device not connected"));
  return sidebar;
}
function assertCheetahSidebar(doc: TestDocument): TestHtmlElement {
  const sidebar = assertDisconnectedSidebar(doc);
  assertLacks(sidebar.textContent, "Unsupported");
  assertHas(sidebar.textContent, "cheetah");
  return sidebar;
}
async function openDestructiveConfirm(doc: TestDocument): Promise<TestHtmlElement> {
  await checkAndFlush(doc);
  assert.ok(doc.body.textContent.includes("Unlocked"));
  findBtn(doc, "Local files").click();
  const input = qEl(doc, 'input[accept=".zip,.img"]', "file input");
  const file = new File([new Uint8Array(64)], "super_empty.img");
  act(() => void asHtmlElement(input.parentNode, "dropzone").dispatchEvent(
    Object.assign(new TestEvent("drop"), { dataTransfer: { files: [file] } })
  ));
  await flushMicrotasks();
  assert.ok(doc.body.textContent.includes("Wipe super (super_empty.img)"));
  findBtn(doc, "Start flashing").click();
  return byRole(doc, "alertdialog");
}
async function openAdbReboot(doc: TestDocument, label: string, dests: string[]) {
  await checkAndFlush(doc, 60);
  assertHas(doc.body.textContent, "Format Data and start ADB Sideload");
  findBtn(doc, label).click();
  const modal = byRole(doc, "alertdialog");
  assertHas(modal.textContent, `${label}?`, "Pixel 7 Pro (cheetah) [ADB1]");
  assert.equal(hasReboot(dests), false);
  return modal;
}
async function cancelThenConfirm(doc: TestDocument, modal: TestHtmlElement, label: string, sent: () => boolean) {
  findBtn(modal, "Cancel").click();
  noRole(doc, "alertdialog");
  assert.equal(sent(), false);
  findBtn(doc, label).click();
  await clickFlush(byRole(doc, "alertdialog"), label, 40);
  noRole(doc, "alertdialog");
  assert.equal(sent(), true);
}

describe("WebFlasherWorkbench", () => {
  afterEach(cleanupActiveTestDom);
  it("mounts panels, hides removed search/Connect phone, and shows WebUSB alert", async () => {
    assert.equal(WebFlasherWorkbench, WebFlasherWorkbenchDefault);
    await withWorkbench({ strict: true }, async (doc) => {
      assert.equal(doc.querySelector("main"), null);
      const header = qEl(doc, "header");
      assert.equal(qEl(header, "h1").textContent.trim(), "Web Installer");
      assert.equal(header.querySelector("p"), null);
      assert.equal(doc.querySelector('input[aria-label="Search AxionOS devices"]'), null);
      assert.deepEqual(doc.querySelectorAll("h2").map((e) => e.textContent.trim()), ["Build", "Install", "Unsupported"]);
      assertTabsDisabled(doc, true);
      assert.equal(countBtns(doc, "Connect phone"), 0);
      const alert = byRole(doc, "alert");
      assertHas(alert.textContent, "USB flashing requires Chrome, Edge, or Brave");
      assertLacks(alert.textContent, "browse builds", "copy manual commands");
      assertHas(qEl(alert, 'a[href="/download"]', "downloads link").textContent, "Downloads page");
      assertHas(doc.body.textContent, "WebUSB is not available in this browser.");
      assertLacks(doc.body.textContent, "select Check device");
      assert.equal(alert.querySelector("svg")?.getAttribute("aria-hidden"), "true");
    });
    await withWorkbench({ usb: createFakeFastbootUsb().usb }, async (doc) => {
      noRole(doc, "alert");
      assert.equal(countBtns(doc, "Check device"), 1);
      assert.equal(countBtns(sidebarOf(doc), "Check device"), 1);
      findBtn(doc, "Logs").click();
      assert.notEqual(doc.querySelector('[role="log"]'), null);
    });
  });
  it("loads official devices from fetch and recovers from error via Retry", async () => {
    let calls = 0;
    const fetch = async (url: string) => url !== OFFICIAL_DOWNLOADS_URL ? jsonRes({ files: [] })
      : ++calls === 1 ? new Response("down", { status: 503 }) : jsonRes({ devices: [CHEETAH, LYNX] });
    await withWorkbench({ devices: [], usb: createFakeFastbootUsb().usb, fetch }, async (doc) => {
      await flushMicrotasks();
      assertHas(byRole(doc, "alert").textContent, "HTTP 503");
      await clickFlush(doc, "Try again");
      noRole(doc, "alert");
      await checkAndFlush(doc);
      assertHas(doc.body.textContent, "Pixel 7 Pro");
      assert.equal(calls, 2);
    });
  });
  it("loads release bundle on USB connect, switches mode, and disables on disconnect", async () => {
    const fake = createFakeFastbootUsb();
    await withWorkbench(cheetahOpts(fake.usb), async (doc) => {
      assertHas(doc.body.textContent, "Connect your phone to load builds");
      assertTabsDisabled(doc, true);
      await checkAndFlush(doc);
      assertTabsDisabled(doc, false);
      assertHas(doc.body.textContent, "AxionOS 2.9", CHEETAH_RELEASE.filename, "Pixel 7 Pro", "Required boot images");
      assert.equal(findBtn(doc, "Start flashing").disabled, false);
      await clickFlush(doc, "Update");
      assert.equal(findBtn(doc, "Update").getAttribute("aria-selected"), "true");
      assertHas(doc.body.textContent, "No delta update is available for this build");
      await disconnectAndFlush(fake);
      assertTabsDisabled(doc, true);
      assertHas(doc.body.textContent, "Connect your phone and select Check device", "Connect your phone to load builds");
      assertLacks(doc.body.textContent, "AxionOS 2.9");
      assertDisconnectedSidebar(doc);
      findBtn(doc, "Logs").click();
      assertHas(byRole(doc, "log").textContent, "Phone disconnected.");
    });
  });
  it("derives local plan, guards confirm, and clears steps on mode change", async () => {
    const fake = createFakeFastbootUsb();
    await withWorkbench({ usb: fake.usb }, async (doc) => {
      const modal = await openDestructiveConfirm(doc);
      assertHas(modal.textContent, "Confirm before flashing", "super_empty.img");
      await cancelThenConfirm(doc, modal, "Start flashing", () => fake.commands.includes("update-super:super:wipe"));
      assertHas(doc.body.textContent, "2 of 2 steps complete");
      for (const tab of ["Clean install", "Local files"]) {
        findBtn(doc, tab).click();
        assertLacks(doc.body.textContent, "2 of 2 steps complete");
      }
      assertLacks(qEl(doc, "ol", "step list").textContent, "Done");
    });
  });
  it("closes confirm and disables flashing controls on disconnect until reconnect", async () => {
    const fake = createFakeFastbootUsb();
    await withWorkbench({ usb: fake.usb }, async (doc) => {
      assertHas((await openDestructiveConfirm(doc)).textContent, "SER1");
      await disconnectAndFlush(fake);
      noRole(doc, "alertdialog");
      assertTabsDisabled(doc, true);
      assert.equal(findBtn(doc, "Start flashing").disabled, true);
      assertDisconnectedSidebar(doc);
      await checkAndFlush(doc);
      assertHas(doc.body.textContent, "Unlocked");
      assertTabsDisabled(doc, false);
      assert.equal(findBtn(doc, "Start flashing").disabled, false);
      noRole(doc, "alertdialog");
      assert.equal(fake.commands.includes("update-super:super:wipe"), false);
    });
  });
  it("overrides fastboot profile with samsung recovery fallback on live ADB", async () => {
    await withWorkbench({ usb: createSamsungAdbUsb("cheetah").usb, fetch: cheetahFetch }, async (doc) => {
      await checkAndFlush(doc);
      findBtn(doc, "More details").click();
      assertHas(doc.body.textContent, "Samsung (Custom Recovery)",
        "does not need separate boot images", "Boot into your pre-installed custom recovery");
    });
  });
  it("syncs catalog and holds loading state after mid-flash swap to another device", async () => {
    const cheetahOta = Promise.withResolvers<Response>();
    const usb = createSwitchingFastbootUsb([["lynx", "LYNX1"], ["cheetah", "CHEE1"]]);
    await withWorkbench(cheetahOpts(usb, { fetch: makeFetch(cheetahOta.promise) }), async (doc) => {
      await checkAndFlush(doc);
      assertHas(doc.body.textContent, LYNX_RELEASE.filename);
      await clickFlush(doc, "Update");
      await clickFlush(doc, "Start flashing", 20);
      await clickFlush(byRole(doc, "status"), "Check device", 40);
      await clickFlush(doc, "Stop flashing", 20);
      assert.notEqual(doc.querySelector('[aria-busy="true"]'), null);
      assertLacks(doc.body.textContent, "No official");
      cheetahOta.resolve(jsonRes({ response: [CHEETAH_RELEASE] }));
      await flushMicrotasks(40);
      assert.equal(doc.querySelector('[aria-busy="true"]'), null);
      assertHas(doc.body.textContent, CHEETAH_RELEASE.filename);
      assert.equal(findBtn(doc, "Start flashing").disabled, false);
    });
  });
  it("shows connected-phone empty states for unofficial devices without selector", async () => {
    await withWorkbench({ devices: [CHEETAH], usb: createFakeFastbootUsb("unlisted", "UNL1").usb }, async (doc) => {
      await checkAndFlush(doc);
      for (const [tab, label] of [[null, "builds"], ["Snapshots", "snapshot files"]] as const) {
        if (tab) await clickFlush(doc, tab);
        assertHas(doc.body.textContent, `No official ${label} are available for this phone.`);
        assertLacks(doc.body.textContent, "Choose a device above");
      }
    });
  });
  it("shows inline connectError in sidebar, auto-expands Logs, and clears on cancel", async () => {
    let attempt = 0;
    const usb = fakeHost(async () => [], async () => {
      throw ++attempt === 1 ? new UsbInterfaceClaimError() : new DOMException("No device selected.", "NotFoundError");
    });
    await withWorkbench({ usb }, async (doc) => {
      await checkAndFlush(doc, 20);
      const sidebar = sidebarOf(doc);
      assertHas(byRole(sidebar, "alert").textContent, "ADB server may be holding this phone");
      assertHas(byRole(doc, "log").textContent, "ADB server may be holding this phone");
      findBtn(doc, "Logs").click();
      noRole(doc, "log");
      await checkAndFlush(doc, 20);
      noRole(sidebar, "alert");
    });
  });
  it("confirms notice Reboot to bootloader before sending ADB reboot", async () => {
    const fake = createFakeAdbUsb("cheetah", "ADB1");
    await withWorkbench({ usb: fake.usb, fetch: cheetahFetch }, async (doc) => {
      const modal = await openAdbReboot(doc, "Reboot to bootloader", fake.destinations);
      assertHas(doc.body.textContent, "Reboot into Bootloader Fastboot mode");
      await cancelThenConfirm(doc, modal, "Reboot to bootloader",
        () => fake.destinations.includes("reboot:bootloader\0"));
    });
  });
  it("clears inline step reboot dialog on disconnect without reopening on reconnect", async () => {
    const fake = createFakeAdbUsb("cheetah", "ADB1");
    await withWorkbench({ usb: fake.usb, fetch: cheetahFetch }, async (doc) => {
      await openAdbReboot(doc, "Reboot to sideload", fake.destinations);
      await disconnectAndFlush(fake);
      noRole(doc, "alertdialog");
      await checkAndFlush(doc, 60);
      assertHas(doc.body.textContent, "Pixel 7 Pro");
      noRole(doc, "alertdialog");
      assert.equal(hasReboot(fake.destinations), false);
    });
  });
  it("persists ?device=cheetah while disconnected and keeps plain /flash Unsupported", async () => {
    const opts = cheetahOpts(createFakeFastbootUsb().usb);
    await withWorkbench({ ...opts, search: "device=cheetah" }, async (doc) => {
      await flushMicrotasks();
      const sidebar = assertCheetahSidebar(doc);
      const photo = sidebar.querySelector("img");
      assert.equal(photo?.getAttribute("alt"), "Pixel 7 Pro");
      assertHas(photo?.getAttribute("src") ?? "", "/OTA/Banners/devices/cheetah.webp");
      findBtn(sidebar, "Check device");
      assertHas(asHtmlElement(sidebar.parentNode, "sidebar column").getAttribute("class") ?? "", "order-first", "lg:order-last");
    });
    await withWorkbench(opts, async (doc) => {
      const sidebar = sidebarOf(doc);
      assert.equal(qEl(sidebar, "h2", "sidebar title").textContent, "Unsupported");
      assertLacks(sidebar.textContent, "Device not connected");
    });
  });
  it("keeps ?device=cheetah locked when an unofficial larry device connects", async () => {
    const fake = createFakeFastbootUsb("larry", "LARRY1");
    await withWorkbench(cheetahOpts(fake.usb, { search: "device=cheetah&flavor=gms" }), async (doc) => {
      await flushMicrotasks();
      await checkAndFlush(doc);
      const sidebar = assertCheetahSidebar(doc);
      assertHas(byRole(sidebar, "alert").textContent,
        "Pixel 7 Pro not detected. Are you sure the plugged-in device is Pixel 7 Pro?");
      assertTabsDisabled(doc, true);
      assertLacks(doc.body.textContent, "No official builds are available for this phone");
    });
  });
});
