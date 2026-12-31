// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADB_AUTH_TYPE, ADB_COMMAND, ADB_MAX_DATA, ADB_USB_FILTER, ADB_VERSION, SIDELOAD_BLOCK_SIZE,
  decodeAdbHeader, encodeAdbPacket, type DecodedAdbHeader,
} from "./adbProtocol";
import {
  AdbWebUsbClient, type AdbClientOptions, type AdbTimeoutScheduler,
} from "./adbTransport";
import type { AdbPacket, TransferProgress } from "./types";
import { EMPTY_BYTES } from "./usbDevice";

const { CNXN, AUTH, OPEN, OKAY, CLSE, WRTE } = ADB_COMMAND;
const { TOKEN, SIGNATURE, RSAPUBLICKEY } = ADB_AUTH_TYPE;
const enc = (value: string) => new TextEncoder().encode(value);
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const makePacket = (
  command: number, arg0: number, arg1: number, data: Uint8Array<ArrayBuffer> = EMPTY_BYTES,
): AdbPacket => ({ command, arg0, arg1, data });
interface HoldHook {
  entered: Promise<void>;
  release: () => void;
  hook: () => Promise<void>;
}

interface ScheduledTimer {
  ms: number;
  fire: () => void;
  cancelled: boolean;
}

interface FakeScheduler {
  scheduler: AdbTimeoutScheduler;
  timers: ScheduledTimer[];
}

function createFakeScheduler(): FakeScheduler {
  const timers: ScheduledTimer[] = [];
  const scheduler: AdbTimeoutScheduler = {
    schedule(ms, onTimeout) {
      const entry: ScheduledTimer = { ms, fire: onTimeout, cancelled: false };
      timers.push(entry);
      return () => { entry.cancelled = true; };
    },
  };
  return { scheduler, timers };
}
function createHoldHook(error?: Error): HoldHook {
  const [entered, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const hook = async () => {
    entered.resolve();
    await gate.promise;
    if (error) throw error;
  };
  return { entered: entered.promise, release: gate.resolve, hook };
}
async function expectStale(
  client: AdbWebUsbClient, hold: HoldHook, op: Promise<unknown>,
  afterReconnect?: () => void, pattern = /Phone disconnected\.$/,
) {
  await hold.entered;
  await client.close();
  await client.connect();
  afterReconnect?.();
  hold.release();
  await assert.rejects(op, pattern);
}
interface MockUsbOptions {
  onPacket?: (packet: AdbPacket, usb: MockUsb) => boolean | void | Promise<boolean | void>;
  banner?: string;
  maxData?: number;
  packetSize?: number;
  withAdbInterface?: boolean;
  zlpStatus?: USBOutTransferResult["status"];
  claimHook?: () => Promise<void> | void;
  openHook?: () => Promise<void> | void;
  transferInHook?: () => Promise<void> | void;
}
class MockUsb {
  readonly vendorId = 0x18d1;
  readonly productId = 0x4ee7;
  readonly deviceClass = 0;
  readonly deviceSubclass = 0;
  readonly deviceProtocol = 0;
  readonly manufacturerName = "Test";
  readonly productName = "Device";
  readonly configuration: USBConfiguration;
  readonly configurations: readonly USBConfiguration[];
  readonly serialNumber = "USB-SER-01";
  opened = false;
  readonly sent: AdbPacket[] = [];
  readonly ops: string[] = [];
  readonly rxQueue: Array<Uint8Array<ArrayBuffer> | Error> = [];
  private pendingHeader: DecodedAdbHeader | null = null;

  constructor(private readonly options: MockUsbOptions = {}) {
    const { classCode: ic, subclassCode: isc, protocolCode: ip } = ADB_USB_FILTER;
    const endpoints = (["in", "out"] as const).map((direction, i) =>
      ({ endpointNumber: i + 1, direction, type: "bulk", packetSize: options.packetSize ?? 512 }));
    const alt = {
      alternateSetting: 0, interfaceClass: ic, interfaceSubclass: isc,
      interfaceProtocol: ip, endpoints,
    };
    const interfaces = options.withAdbInterface === false
      ? [] : [{ interfaceNumber: 0, alternate: alt, alternates: [alt], claimed: false }];
    this.configuration = { configurationValue: 1, interfaces } as unknown as USBConfiguration;
    this.configurations = [this.configuration];
  }
  async open() {
    await this.options.openHook?.();
    this.opened = true;
    this.ops.push("open");
  }
  async close() { this.opened = false; }
  async claimInterface() { await this.options.claimHook?.(); }
  async selectConfiguration() {}
  async selectAlternateInterface() {}
  async releaseInterface() {}
  async clearHalt() {}
  async reset() {}
  createClient(onPrompt?: () => void, clientOptions?: AdbClientOptions) {
    return new AdbWebUsbClient(this, undefined, onPrompt, clientOptions);
  }
  async connect(onPrompt?: () => void, clientOptions?: AdbClientOptions) {
    const client = this.createClient(onPrompt, clientOptions);
    return client.connect().then(() => client);
  }
  enqueue(cmd: number, a0: number, a1: number, data: Uint8Array<ArrayBuffer> = EMPTY_BYTES) {
    const { header, payload } = encodeAdbPacket(makePacket(cmd, a0, a1, data));
    this.rxQueue.push(...(payload.byteLength > 0 ? [header, payload] : [header]));
    return true;
  }
  replyStream(remoteId: number, localId: number, chunks: Uint8Array<ArrayBuffer>[], close = true) {
    this.enqueue(OKAY, remoteId, localId);
    for (const chunk of chunks) this.enqueue(WRTE, remoteId, localId, chunk);
    return close ? this.enqueue(CLSE, remoteId, localId) : true;
  }
  async transferOut(endpoint: number, data: BufferSource): Promise<USBOutTransferResult> {
    assert.equal(endpoint, 2);
    const bytes = data as Uint8Array;
    if (bytes.byteLength === 0) return { bytesWritten: 0, status: this.options.zlpStatus ?? "ok" };
    const ok: USBOutTransferResult = { bytesWritten: bytes.byteLength, status: "ok" };
    const hdr = this.pendingHeader ?? decodeAdbHeader(bytes);
    if (!this.pendingHeader && hdr.dataLength > 0) {
      this.pendingHeader = hdr;
      return ok;
    }
    const body = this.pendingHeader ? bytes.slice() : EMPTY_BYTES;
    const packet = makePacket(hdr.command, hdr.arg0, hdr.arg1, body);
    this.pendingHeader = null;
    this.sent.push(packet);
    if ((await this.options.onPacket?.(packet, this)) !== true && packet.command === CNXN) {
      const banner = enc(this.options.banner ?? "device::\0");
      this.enqueue(CNXN, ADB_VERSION, this.options.maxData ?? 4096, banner);
    }
    return ok;
  }
  async transferIn(endpoint: number): Promise<USBInTransferResult> {
    assert.equal(endpoint, 1);
    await this.options.transferInHook?.();
    const next = this.rxQueue.shift();
    if (next instanceof Error) throw next;
    const data = next ? new DataView(next.buffer, next.byteOffset, next.byteLength) : null;
    return { data, status: "ok" };
  }
}

describe("AdbWebUsbClient", () => {
  it("enforces maxData, CNXN minimum, poisoning, and epoch-guarded stale failures", async () => {
    const hold = createHoldHook(new Error("stale read"));
    let holdNext = false;
    const usb = new MockUsb({
      banner: "sideload::\0", maxData: 2048, packetSize: 64,
      transferInHook: () => (holdNext ? ((holdNext = false), hold.hook()) : undefined),
    });
    const client = await usb.connect();
    await assert.rejects(client.sendPacket(makePacket(WRTE, 1, 2, new Uint8Array(2049))), /2048/);
    await assert.rejects(new MockUsb({ maxData: 16 }).connect(), /below minimum 1024/);
    await assert.rejects(
      new MockUsb({ withAdbInterface: false }).connect(), /Phone is not in ADB mode\./,
    );
    const corrupt = encodeAdbPacket(makePacket(WRTE, 7, 1, enc("hi")));
    corrupt.payload[0] ^= 0xff;
    usb.rxQueue.push(corrupt.header, corrupt.payload);
    await assert.rejects(client.readPacket(), /checksum mismatch/);
    await assert.rejects(client.readPacket(), /Phone connection lost/);
    await client.connect();
    holdNext = true;
    await expectStale(client, hold, client.readPacket(), undefined, /stale read/);
    assert.equal((await client.probeDevice()).mode, "adb-sideload");
    const stallClient = await new MockUsb({ packetSize: 64, zlpStatus: "stall" }).connect();
    await assert.rejects(stallClient.sendPacket(makePacket(WRTE, 1, 2, new Uint8Array(64))), /ZLP/);
    await assert.rejects(stallClient.sendPacket(makePacket(OKAY, 1, 2)), /Phone connection lost/);
  });

  it("serializes connect, close-during-connect, mid-handshake close, and reconnect", async () => {
    const openHold = createHoldHook();
    const usb = new MockUsb({ openHook: openHold.hook });
    const client = usb.createClient();
    const [first, second] = [client.connect(), client.connect()];
    await assert.rejects(client.probeDevice(), /Phone is not connected\./);
    openHold.release();
    await Promise.all([first, second]);
    assert.equal(usb.ops.filter((op) => op === "open").length, 1);
    await client.close();
    await client.connect();
    assert.equal(usb.opened, true);
    for (const hook of ["openHook", "transferInHook"] as const) {
      const hold = createHoldHook();
      const targetUsb = new MockUsb({ [hook]: hold.hook });
      const targetClient = targetUsb.createClient();
      const pending = targetClient.connect();
      await hold.entered;
      const closing = targetClient.close();
      hold.release();
      await Promise.all([assert.rejects(pending, /Phone disconnected\.$/), closing]);
      assert.equal(targetUsb.opened, false);
    }
  });

  it("handles AUTH prompt, attempt cap, and MAX_HANDSHAKE_PACKETS cap", async () => {
    const token = new Uint8Array(20).fill(0x5a);
    let authPrompts = 0;
    const authUsb = new MockUsb({
      onPacket: (p, u) => (p.command === CNXN || (p.command === AUTH && p.arg0 === SIGNATURE))
        ? u.enqueue(AUTH, TOKEN, 0, token)
        : u.enqueue(CNXN, ADB_VERSION, ADB_MAX_DATA, enc("device::\0")),
    });
    await authUsb.connect(() => { authPrompts += 1; });
    assert.equal(authPrompts, 1);
    assert.equal(authUsb.sent.some((p) => p.command === AUTH && p.arg0 === RSAPUBLICKEY), true);
    const tooManyTokens = (p: AdbPacket, u: MockUsb) => p.command === CNXN &&
      Array.from({ length: 5 }, () => u.enqueue(AUTH, TOKEN, 0, token)).length > 0;
    await assert.rejects(
      new MockUsb({ onPacket: tooManyTokens }).connect(),
      /USB debugging was denied on your phone\./,
    );
    const flood = (p: AdbPacket, u: MockUsb) =>
      p.command === CNXN && Array.from({ length: 64 }, () => u.enqueue(OKAY, 1, 1)).length > 0;
    await assert.rejects(
      new MockUsb({ onPacket: flood }).connect(),
      /Phone did not respond over ADB\. Replug the cable and try again\./,
    );
  });

  it("recovers from stale AUTH token without repeating RSAPUBLICKEY", async () => {
    const token = new Uint8Array(20).fill(0x3c);
    const staleSched = createFakeScheduler();
    let stalePrompts = 0;
    const staleUsb = new MockUsb({
      onPacket: (p, u) => {
        if (p.command === CNXN) {
          return [0, 1, 2].every(() => u.enqueue(AUTH, TOKEN, 0, token));
        }
        return p.command === AUTH && p.arg0 === RSAPUBLICKEY
          ? u.enqueue(CNXN, ADB_VERSION, ADB_MAX_DATA, enc("device::\0")) : true;
      },
    });
    await staleUsb.connect(() => { stalePrompts += 1; }, { scheduler: staleSched.scheduler });
    const pubKeys = staleUsb.sent.filter((p) => p.command === AUTH && p.arg0 === RSAPUBLICKEY);
    assert.deepEqual([stalePrompts, pubKeys.length], [1, 1]);
    assert.equal(staleSched.timers.every((t) => t.cancelled), true);
  });

  it("enforces 45s auth prompt timeout with phone approval guidance", async () => {
    const [token, authHold, authSched] = [
      new Uint8Array(20).fill(0x3c), createHoldHook(), createFakeScheduler(),
    ];
    let holdAfterPubKey = false;
    const timeoutUsb = new MockUsb({
      onPacket: (p, u) => (p.command === CNXN || (p.command === AUTH && p.arg0 === SIGNATURE))
        ? u.enqueue(AUTH, TOKEN, 0, token) : ((holdAfterPubKey = true), true),
      transferInHook: () =>
        (holdAfterPubKey ? ((holdAfterPubKey = false), authHold.hook()) : undefined),
    });
    const pendingAuth = timeoutUsb.connect(undefined, { scheduler: authSched.scheduler });
    await authHold.entered;
    assert.equal(authSched.timers.at(-1)?.ms, 45_000);
    authSched.timers.at(-1)?.fire();
    await assert.rejects(
      pendingAuth, /Tap Allow on your phone for USB debugging, then select Check device\./,
    );
    authHold.release();
    assert.equal(timeoutUsb.opened, false);
  });

  it("propagates abort signal and 10s timeout in probeDevice", async () => {
    const handshakeHold = createHoldHook();
    const probeSched = createFakeScheduler();
    const probeUsb = new MockUsb({
      onPacket: (p) => (p.command === OPEN ? handshakeHold.hook().then(() => true) : false),
    });
    const probeClient = await probeUsb.connect(undefined, { scheduler: probeSched.scheduler });
    await assert.rejects(
      probeClient.probeDevice(AbortSignal.abort()),
      (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    );
    const pendingProbe = probeClient.probeDevice();
    await handshakeHold.entered;
    assert.equal(probeSched.timers.at(-1)?.ms, 10_000);
    probeSched.timers.at(-1)?.fire();
    await assert.rejects(pendingProbe, /Could not read phone info over ADB\. Try again\./);
    handshakeHold.release();
    await assert.rejects(probeClient.readPacket(), /Phone connection lost/);
  });

  it("poisons on mid-flight probeDevice abort and closes on handshake abort", async () => {
    const isAbort = (err: unknown) => err instanceof DOMException && err.name === "AbortError";
    const [inHold, hsHold, ac, hsAc] = [
      createHoldHook(), createHoldHook(), new AbortController(), new AbortController(),
    ];
    let inCount = 0;
    const usb = new MockUsb({
      onPacket: (p, u) => p.command === OPEN && ((inCount = 2), u.enqueue(OKAY, 60, p.arg0)),
      transferInHook: () => (inCount > 0 && --inCount === 0 ? inHold.hook() : undefined),
    });
    const client = await usb.connect();
    await assert.rejects(client.connect(AbortSignal.abort()), isAbort);
    const pending = client.probeDevice(ac.signal);
    await inHold.entered;
    ac.abort();
    await assert.rejects(pending, isAbort);
    await assert.rejects(client.readPacket(), /Phone connection lost/);
    inHold.release();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    assert.equal(usb.sent.some((p) => p.command === CLSE), false);
    const hsUsb = new MockUsb({
      onPacket: (p) => p.command === CNXN,
      transferInHook: () => hsHold.hook(),
    });
    const hsClient = hsUsb.createClient();
    const pendingHs = hsClient.connect(hsAc.signal);
    await hsHold.entered;
    hsAc.abort();
    await assert.rejects(pendingHs, isAbort);
    assert.equal(hsUsb.opened, false);
    hsHold.release();
    await assert.rejects(hsClient.probeDevice(), /Phone is not connected\./);
  });

  it("probes modes, decodes split UTF-8, and enforces shell stream bounds", async () => {
    const slClient = await new MockUsb({ banner: "sideload:S:ro.product.device=lynx\0" }).connect();
    assert.equal((await slClient.probeDevice()).codename, "lynx");
    const big = new Uint8Array(ADB_MAX_DATA);
    const routes: Record<string, (id: number, usb: MockUsb) => boolean> = {
      "shell:getprop\0": (id, u) => u.replyStream(40, id, [enc("[ro.product.device]: [cheetah]")]),
      "shell:utf8\0": (id, u) => u.enqueue(OKAY, 10, id) &&
        u.replyStream(10, id, [new Uint8Array([99, 97, 102, 195]), new Uint8Array([169, 33])]),
      "shell:refuse\0": (id, u) => u.enqueue(CLSE, 0, id),
      "shell:flood\0": (id, u) => u.replyStream(12, id, Array(9).fill(big), false),
      "shell:empty\0": (id, u) => u.replyStream(13, id, Array(257).fill(EMPTY_BYTES), false),
      "shell:okayflood\0": (id, u) =>
        Array.from({ length: 258 }, () => u.enqueue(OKAY, 15, id)).length > 0,
    };
    const client = await new MockUsb({
      onPacket: (p, u) => p.command === OPEN && routes[dec(p.data)]?.(p.arg0, u),
    }).connect();
    assert.equal(await client.shell("utf8"), "café!");
    assert.equal((await client.probeDevice()).codename, "cheetah");
    await assert.rejects(client.shell("refuse"), /refused stream/);
    await assert.rejects(client.shell("flood"), /maximum buffer size/);
    await assert.rejects(client.shell("empty"), /empty WRTE/);
    await assert.rejects(client.shell("okayflood"), /too many unexpected OKAY/);
  });

  it("closes on reboot disconnect or clean reply and guards stale reboot", async () => {
    const netErr = new DOMException("", "NetworkError");
    const hold = createHoldHook(netErr);
    let holdReboot = false;
    const rebootUsb = new MockUsb({
      banner: "sideload::\0",
      onPacket: (p, u) => {
        if (p.command !== OPEN) return false;
        const dest = dec(p.data);
        if (dest === "reboot:recovery\0") return u.replyStream(41, p.arg0, [enc("bad")]);
        return dest === "reboot:bootloader\0"
          ? !holdReboot && u.rxQueue.push(netErr) > 0 : u.replyStream(42, p.arg0, []);
      },
      transferInHook: () => (holdReboot ? ((holdReboot = false), hold.hook()) : undefined),
    });
    const client = await rebootUsb.connect();
    await assert.rejects(client.reboot("recovery"), /ADB reboot failed: bad/);
    assert.equal(rebootUsb.opened, true);
    for (const target of ["bootloader", "system"] as const) {
      await client.reboot(target);
      assert.equal(rebootUsb.opened, false);
      await client.connect();
    }
    holdReboot = true;
    await expectStale(client, hold, client.reboot("bootloader"));
    assert.equal(rebootUsb.opened, true);
    assert.equal((await client.probeDevice()).mode, "adb-sideload");
  });

  it("rejects stale openStream and readStreamText across close and reconnect", async () => {
    const [openHold, loopHold] = [createHoldHook(), createHoldHook()];
    const usb = new MockUsb({
      banner: "sideload::\0",
      onPacket: (p, u) => {
        const dest = p.command === OPEN ? dec(p.data) : "";
        if (dest === "shell:stale\0") return openHold.hook().then(() => true);
        if (dest === "shell:loop\0") return u.replyStream(50, p.arg0, [enc("part")], false);
        if (p.command === OKAY && p.arg1 === 50) return loopHold.hook().then(() => true);
      },
    });
    const client = await usb.connect();
    const queue = (tag: string) => () => { usb.enqueue(WRTE, 99, 77, enc(tag)); };
    await expectStale(client, openHold, client.openStream("shell:stale"), queue("ok"));
    assert.equal(dec((await client.readPacket()).data), "ok");
    await expectStale(client, loopHold, client.shell("loop"), queue("kept"));
    assert.equal(dec((await client.readPacket()).data), "kept");
    assert.equal((await client.probeDevice()).mode, "adb-sideload");
  });

  it("sideloads via runAdbSideload and suppresses CLSE after abort", async () => {
    const payload = new Uint8Array(SIDELOAD_BLOCK_SIZE + 128).map((v, i) => (v + i) & 0xff);
    const [rx, events]: [Uint8Array[], TransferProgress[]] = [[], []];
    const [zero, done] = [enc("00000000"), enc("DONEDONE")];
    const slUsb = new MockUsb({
      banner: "sideload::\0", maxData: 32768,
      onPacket: (p, u) => {
        if (p.command === OPEN) return u.replyStream(20, p.arg0, [zero], false);
        if (p.command !== WRTE) return false;
        rx.push(p.data);
        if (rx.length > 2) return u.enqueue(WRTE, 20, p.arg0, done) && u.enqueue(CLSE, 20, p.arg0);
        u.enqueue(OKAY, 20, p.arg0);
        return rx.length === 2 ? u.enqueue(WRTE, 20, p.arg0, enc("00000001")) : true;
      },
    });
    await (await slUsb.connect()).sideload(new Blob([payload]), (p) => events.push(p));
    assert.deepEqual(new Uint8Array(Buffer.concat(rx)), payload);
    assert.equal(events.at(-1)?.percent, 100);
    const ac = new AbortController();
    const abortUsb = new MockUsb({
      onPacket: (p, u) => p.command === OPEN ? u.replyStream(31, p.arg0, [zero], false)
        : p.command === WRTE && (ac.abort(), u.enqueue(OKAY, 31, p.arg0)),
    });
    const abortClient = await abortUsb.connect();
    await assert.rejects(abortClient.sideload(new Blob([payload]), undefined, ac.signal), /abort/i);
    assert.equal(abortUsb.sent.some((packet) => packet.command === CLSE), false);
    await assert.rejects(abortClient.shell("id"), /Phone connection lost/);
  });

  it("propagates signal into openAndClaimInterface and aborts claim retry", async () => {
    const ac = new AbortController(), origSet = globalThis.setTimeout;
    const usb = new MockUsb({
      claimHook: async () => {
        throw new DOMException("Unable to claim interface.", "NetworkError");
      },
    });
    globalThis.setTimeout = ((cb: () => void, ms?: number) => (
      queueMicrotask(() => ac.abort()), origSet(cb, ms)
    )) as typeof setTimeout;
    try {
      await assert.rejects(usb.createClient().connect(ac.signal),
        (err: unknown) => err instanceof DOMException && err.name === "AbortError");
    } finally {
      globalThis.setTimeout = origSet;
    }
    assert.deepEqual([usb.ops.filter((op) => op === "open").length, usb.opened], [1, false]);
  });
});
