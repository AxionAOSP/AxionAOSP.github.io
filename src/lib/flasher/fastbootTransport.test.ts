// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SPARSE_HEADER_MAGIC } from "./fastbootProtocol";
import { FastbootCommandError, FastbootWebUsbClient } from "./fastbootTransport";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type TransferInReply = USBInTransferResult | Promise<USBInTransferResult>;
type Responder = (command: string) => TransferInReply[];
const LOGICAL_VARS: ReadonlyArray<[string, string]> = [
  ["is-userspace", "yes"], ["slot-count", "2"], ["current-slot", "a"],
  ["max-download-size", "8192"], ["has-slot:system", "yes"], ["is-logical:system_a", "yes"],
];
const isAbortError = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

function createDeferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function packet(text: string | null, status: USBInTransferResult["status"] = "ok") {
  const data = text === null ? null : new DataView(encoder.encode(text).buffer);
  return { data, status } as USBInTransferResult;
}
function makeSparseBlob(blocks: number): Blob {
  const bytes = new Uint8Array(40 + blocks * 4096).fill(0x5a, 40);
  const view = new DataView(bytes.buffer);
  const words = [
    SPARSE_HEADER_MAGIC,
    1,
    (12 << 16) | 28,
    4096,
    blocks,
    1,
    0,
    0xcac1,
    blocks,
    12 + blocks * 4096,
  ];
  words.forEach((word, index) => view.setUint32(index * 4, word, true));
  return new Blob([bytes]);
}
function createMockClient(
  responder: Responder, protocol = 0x03, openHook?: () => Promise<void>, onTransferIn?: () => void,
  claimHook?: () => Promise<void>,
) {
  const alt = {
    alternateSetting: 0, interfaceClass: 0xff, interfaceSubclass: 0x42, interfaceProtocol: protocol,
    endpoints: [
      { endpointNumber: 1, direction: "in", type: "bulk", packetSize: 512 },
      { endpointNumber: 2, direction: "out", type: "bulk", packetSize: 512 },
    ],
  };
  const cfg = {
    configurationValue: 1, interfaces: [{ interfaceNumber: 0, alternate: alt, alternates: [alt] }],
  } as unknown as USBConfiguration;
  const sentCommands: string[] = [];
  const downloads: Uint8Array[] = [];
  const calls: string[] = [];
  const replyQueue: TransferInReply[] = [];
  let pendingBytes = 0;
  const usbDevice = {
    serialNumber: "FALLBACK01", configuration: cfg, configurations: [cfg], opened: false,
    async open() {
      calls.push("open");
      await openHook?.();
      usbDevice.opened = true;
    },
    async close() {
      calls.push("close");
      usbDevice.opened = false;
      replyQueue.length = 0;
      pendingBytes = 0;
    },
    async claimInterface() {
      await claimHook?.();
    },
    async releaseInterface() {
      calls.push("release");
    },
    async clearHalt() {},
    async transferOut(ep: number, data: BufferSource) {
      assert.equal(ep, 2);
      const bytes = (data as Uint8Array).slice();
      if (pendingBytes > 0) {
        downloads.push(bytes);
        pendingBytes -= bytes.byteLength;
        return { bytesWritten: bytes.byteLength, status: "ok" as const };
      }
      const cmd = decoder.decode(bytes);
      sentCommands.push(cmd);
      const replies = responder(cmd);
      replyQueue.push(...replies);
      const first = replies[0];
      const hex = cmd.startsWith("download:") ? cmd.slice(9) : "";
      if (hex && first && !("then" in first) && first.data
        && decoder.decode(first.data) === `DATA${hex}`) {
        pendingBytes = Number.parseInt(hex, 16);
      }
      return { bytesWritten: bytes.byteLength, status: "ok" as const };
    },
    async transferIn(ep: number) {
      assert.equal(ep, 1);
      onTransferIn?.();
      const next = replyQueue.shift();
      assert.ok(next !== undefined, "Expected queued USB IN reply");
      return next;
    },
  };
  const client = new FastbootWebUsbClient(usbDevice as unknown as USBDevice);
  return { client, usbDevice, sentCommands, downloads, calls };
}
async function connectMockClient(responder: Responder, protocol = 0x03, onTransferIn?: () => void) {
  const mock = createMockClient(responder, protocol, undefined, onTransferIn);
  await mock.client.connect();
  return mock;
}
function createVarResponder(entries: ReadonlyArray<[string, string]>): Responder {
  const vars = Object.fromEntries(entries);
  return (cmd) => cmd.startsWith("getvar:")
    ? [packet(Object.hasOwn(vars, cmd.slice(7)) ? `OKAY${vars[cmd.slice(7)]}` : "FAILnone")]
    : cmd.startsWith("download:")
      ? [packet(`DATA${cmd.slice(9)}`), packet("OKAY")] : [packet("OKAY")];
}
async function assertConnectCloseRace(
  client: FastbootWebUsbClient, usbDevice: { opened: boolean }, onStart?: () => void,
) {
  const connectTask = client.connect();
  const closeTask = client.close();
  onStart?.();
  await assert.rejects(connectTask, /closed during connect/);
  await closeTask;
  assert.equal(usbDevice.opened, false);
}

describe("FastbootWebUsbClient", () => {
  it("rejects non-Fastboot devices and reconnects after external close", async () => {
    await assert.rejects(connectMockClient(() => [], 0x01), /Fastboot interface/);
    const claimHook: { current?: () => Promise<void> } = {};
    const { client, usbDevice, calls } = createMockClient(
      () => [packet("OKAY")], 0x03, undefined, undefined,
      () => claimHook.current?.() ?? Promise.resolve(),
    );
    await client.connect();
    usbDevice.opened = false;
    await assert.rejects(client.runCommand("getvar:product"), /not connected/);
    const claimEntered = createDeferred<void>();
    const claimGuard = createDeferred<void>();
    claimHook.current = () => {
      claimEntered.resolve();
      return claimGuard.promise;
    };
    const reconnect = client.connect();
    await claimEntered.promise;
    assert.equal(client.connect(), reconnect);
    await assert.rejects(client.runCommand("getvar:product"), /not connected/);
    claimGuard.resolve();
    await reconnect;
    assert.equal(usbDevice.opened, true);
    assert.equal(calls.filter((call) => call === "open").length, 2);
  });
  it("keeps session open on FAIL and corrupts on transport errors until reconnect", async () => {
    const replies: Record<string, USBInTransferResult[]> = {
      "getvar:missing": [packet("FAILnot\x1bfound")],
      "oem bad": [packet("DATA00000010")],
    };
    const { client } = await connectMockClient((cmd) => replies[cmd] ?? [packet("OKAY0.4")]);
    assert.equal(await client.getVar("missing"), null);
    await assert.rejects(client.runCommand("getvar:missing"), FastbootCommandError);
    assert.equal(await client.getVar("version"), "0.4");
    await assert.rejects(client.runCommand("oem bad"), /DATA/);
    await assert.rejects(client.runCommand("getvar:version"), /desynchronized/);
    await client.connect();
    assert.equal(await client.getVar("version"), "0.4");
  });
  it("downloads blobs and rejects empty or mismatched DATA replies", async () => {
    const base = createVarResponder(LOGICAL_VARS);
    const reply = (cmd: string) => (cmd === "download:00000004"
      ? [packet("DATA00000002")] : base(cmd));
    const { client, sentCommands, downloads } = await connectMockClient(reply);
    const raw = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await assert.rejects(client.downloadBlob(new Blob([])), /empty/);
    await client.downloadBlob(new Blob([raw]));
    assert.deepEqual(sentCommands, ["download:00000008"]);
    assert.deepEqual([...(downloads[0] ?? [])], [...raw]);
    await assert.rejects(client.downloadBlob(new Blob([raw.subarray(0, 4)])), /DATA length/);
    await assert.rejects(client.runCommand("getvar:slot-count"), /desynchronized/);
  });
  it("validates and flashes raw and logical partitions with qualifier stripping", async () => {
    const { client, sentCommands } = await connectMockClient(createVarResponder(LOGICAL_VARS));
    const info = await client.probeDevice();
    sentCommands.length = 0;
    const sparse = makeSparseBlob(2);
    const bad = sparse.slice(0, 8200);
    const raw = new Blob([new Uint8Array(8)]);
    const noUser = { ...info, isUserspace: false };
    await assert.rejects(client.flashPartition("userdata", raw, "all", info), /slot support/);
    await assert.rejects(client.flashPartition("system", sparse, "active", noUser), /fastbootd/);
    await assert.rejects(client.flashPartition("system", bad, "active", info), /Truncated/);
    assert.equal(sentCommands.some((cmd) => /^(?:resize-logical|download)/.test(cmd)), false);
    await client.flashPartition("userdata", raw, "active", info);
    await client.flashPartition("system:raw", new Blob([new Uint8Array(10000)]), "active", info);
    assert.ok(sentCommands.includes("flash:userdata"));
    assert.equal(sentCommands.includes("flash:userdata_a"), false);
    assert.ok(sentCommands.includes("resize-logical-partition:system_a:12288"));
    assert.ok(sentCommands.includes("flash:system_a"));
    assert.equal(sentCommands.some((cmd) => cmd.includes(":raw")), false);
  });
  it("checks custom super vars and emits exact management commands", async () => {
    const vars = createVarResponder([
      ["is-userspace", "yes"], ["slot-count", "2"], ["current-slot", "b"],
      ["super-partition-name", "super_x"], ["partition-size:super_x", "0x10000"],
    ]);
    const { client, sentCommands } = await connectMockClient(vars);
    assert.equal((await client.probeDevice()).rawProperties["partition-size:super_x"], "0x10000");
    await assert.rejects(client.updateSuper(makeSparseBlob(1)), /sparse/);
    const img = new Blob([new Uint8Array([9, 8, 7, 6])]);
    for (const run of [
      () => client.updateSuper(img, "super", false),
      () => client.wipeSuper(img, "super", {}),
      () => client.erasePartition("userdata"),
      () => client.setActiveSlot("b"),
      () => client.oem("device-info"),
      () => client.cancelSnapshotUpdate(),
    ]) {
      await run();
    }
    const expected = [
      "update-super:super", "update-super:super:wipe", "erase:userdata",
      "set_active:b", "oem device-info", "snapshot-update:cancel",
    ];
    assert.ok(expected.every((cmd) => sentCommands.includes(cmd)));
  });
  it("closes on OKAY or disconnect reboots but stays open on FAIL", async () => {
    const reboots: Record<string, USBInTransferResult[]> = {
      "reboot-recovery": [packet("FAILcommand not found")],
      "reboot": [packet(null, "stall")],
      "reboot-fastboot": Array.from({ length: 5 }, () => packet("")),
    };
    let device: { opened: boolean } | null = null;
    let blCalls = 0;
    const { client, usbDevice, sentCommands } = await connectMockClient((cmd) => {
      if (cmd === "reboot-bootloader" && device && ++blCalls === 2) {
        device.opened = false;
        return [];
      }
      return reboots[cmd] ?? [packet("OKAYa")];
    });
    device = usbDevice;
    await assert.rejects(client.reboot("recovery"), FastbootCommandError);
    assert.equal(usbDevice.opened, true);
    assert.equal(await client.getVar("current-slot"), "a");
    await assert.rejects(client.reboot("system", AbortSignal.abort()), isAbortError);
    for (const [target, usbCmd] of [
      ["bootloader", "reboot-bootloader"], ["bootloader", "reboot-bootloader"],
      ["system", "reboot"], ["fastboot", "reboot-fastboot"],
    ] as const) {
      await client.reboot(target);
      assert.ok(sentCommands.includes(usbCmd));
      assert.equal(usbDevice.opened, false);
      await assert.rejects(client.runCommand("getvar:product"), /not connected/);
      await assert.rejects(client.reboot("system"), /not connected/);
      await client.connect();
    }
  });
  it("corrupts on mid-download abort and deduplicates concurrent close", async () => {
    const ac = new AbortController();
    const { client, calls } = await connectMockClient((cmd) => {
      if (!cmd.startsWith("download:")) {
        return [packet("OKAY")];
      }
      ac.abort();
      return [packet(`DATA${cmd.slice(9)}`), packet("OKAY")];
    });
    const blob = new Blob([new Uint8Array(16)]);
    await assert.rejects(client.downloadBlob(blob, undefined, ac.signal), isAbortError);
    await assert.rejects(client.runCommand("getvar:x"), /desynchronized/);
    await Promise.all([client.close(), client.close(), client.close()]);
    assert.deepEqual(calls.filter((c) => c === "release" || c === "close"), ["release", "close"]);
  });
  it("serializes concurrent connect and close races", async () => {
    const openBarrier = createDeferred<void>();
    const slowOpen = createMockClient(() => [packet("OKAY")], 0x03, () => openBarrier.promise);
    await assertConnectCloseRace(slowOpen.client, slowOpen.usbDevice, () => openBarrier.resolve());
    const bad = await connectMockClient((c) => [packet(c === "oem bad" ? "DATA00000010" : "OKAY")]);
    await assert.rejects(bad.client.runCommand("oem bad"), /DATA/);
    const opensBefore = bad.calls.filter((call) => call === "open").length;
    await assertConnectCloseRace(bad.client, bad.usbDevice);
    assert.equal(bad.calls.filter((call) => call === "open").length, opensBefore);
  });
  it("isolates stale transferIn and downloadBlob work after close and reconnect", async () => {
    const staleIn = createDeferred<USBInTransferResult>();
    const inEntered = createDeferred<void>();
    const chunk = createDeferred<ArrayBuffer>();
    const sliceEntered = createDeferred<void>();
    const blob = {
      size: 4,
      slice: () => {
        sliceEntered.resolve();
        return { arrayBuffer: () => chunk.promise };
      },
    } as unknown as Blob;
    const { client, downloads } = await connectMockClient((cmd) => (
      cmd === "getvar:slow" ? [staleIn.promise]
        : cmd === "download:00000004" ? [packet("DATA00000004"), packet("OKAY")]
          : [packet("OKAYpixel")]
    ), 0x03, () => inEntered.resolve());
    const staleCmd = client.runCommand("getvar:slow");
    await inEntered.promise;
    await client.close();
    await client.connect();
    staleIn.reject(new DOMException("Disconnected", "NetworkError"));
    await assert.rejects(staleCmd, /Disconnected/);
    const staleDl = client.downloadBlob(blob);
    await sliceEntered.promise;
    await client.close();
    await client.connect();
    chunk.resolve(new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer);
    await assert.rejects(staleDl, /no longer active/);
    assert.equal(downloads.length, 0);
    assert.equal(await client.getVar("product"), "pixel");
  });
  it("aborts connect pre-abort and during claim retry without reopening", async () => {
    const pre = createMockClient(() => [packet("OKAY")]);
    await assert.rejects(pre.client.connect(AbortSignal.abort()), isAbortError);
    assert.deepEqual(pre.calls, []);
    const ac = new AbortController();
    const origSet = globalThis.setTimeout;
    const mock = createMockClient(() => [packet("OKAY")], 0x03, undefined, undefined, async () => {
      throw new DOMException("Unable to claim interface.", "NetworkError");
    });
    globalThis.setTimeout = ((cb: () => void, ms?: number) => {
      queueMicrotask(() => ac.abort());
      return origSet(cb, ms);
    }) as typeof setTimeout;
    try {
      await assert.rejects(mock.client.connect(ac.signal), isAbortError);
    } finally {
      globalThis.setTimeout = origSet;
    }
    const opens = mock.calls.filter((c) => c === "open").length;
    assert.deepEqual([opens, mock.usbDevice.opened], [1, false]);
  });
  it("supports up to four consecutive 0-byte ZLP IN transfers before failing", async () => {
    let calls = 0;
    const { client } = await connectMockClient((cmd) => {
      if (cmd === "getvar:product") {
        calls += 1;
        return calls === 1
          ? [packet(""), packet(""), packet(""), packet(""), packet("OKAYfastboot-ok")]
          : [packet(""), packet(""), packet(""), packet(""), packet("")];
      }
      return [packet("OKAY")];
    });
    assert.equal(await client.getVar("product"), "fastboot-ok");
    await assert.rejects(client.runCommand("getvar:product"), { name: "NetworkError" });
    await assert.rejects(client.runCommand("getvar:version"), /desynchronized/);
  });
  it("validates getVar names while preserving colons", async () => {
    const vars = createVarResponder([["has-slot:boot", "yes"]]);
    const { client, sentCommands } = await connectMockClient(vars);
    await assert.rejects(client.getVar(""), /variable name cannot be empty/);
    await assert.rejects(client.getVar("   \t "), /variable name cannot be empty/);
    assert.deepEqual(sentCommands, []);
    assert.equal(await client.getVar("  has-slot:boot  "), "yes");
    assert.deepEqual(sentCommands, ["getvar:has-slot:boot"]);
  });
  it("aggregates cumulative progress across multi-chunk flashPartition uploads", async () => {
    const { client, sentCommands, downloads } = await connectMockClient(
      createVarResponder(LOGICAL_VARS),
    );
    const info = await client.probeDevice();
    sentCommands.length = 0;
    downloads.length = 0;
    const events: Array<{
      phase: string;
      transferredBytes: number;
      totalBytes: number;
      percent: number;
    }> = [];
    const rawEvents: typeof events = [];
    await client.flashPartition("system", makeSparseBlob(3), "active", info, {
      onProgress: (event) => events.push(event),
    });
    const chunkCount = sentCommands.filter((cmd) => cmd.startsWith("download:")).length;
    const totalBytes = downloads.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    assert.ok(chunkCount >= 2);
    assert.ok(events.length >= chunkCount);
    assert.equal(events[0]?.phase, `Sending system_a (1/${chunkCount})`);
    assert.equal(events.at(-1)?.phase, `Sending system_a (${chunkCount}/${chunkCount})`);
    assert.equal(events.at(-1)?.transferredBytes, totalBytes);
    assert.equal(events.at(-1)?.percent, 100);
    for (let i = 0; i < events.length; i++) {
      assert.equal(events[i].totalBytes, totalBytes);
      if (i > 0) {
        assert.ok(events[i].transferredBytes >= events[i - 1].transferredBytes);
        assert.ok(events[i].percent >= events[i - 1].percent);
      }
    }
    await client.flashPartition("userdata", new Blob([new Uint8Array(16)]), "active", info, {
      onProgress: (event) => rawEvents.push(event),
    });
    assert.equal(rawEvents.at(-1)?.phase, "Sending userdata");
  });
  it("guards sessionEpoch across ops and isolates stale waiters", async () => {
    const base = createVarResponder(LOGICAL_VARS);
    const gates = new Map<string, PromiseWithResolvers<USBInTransferResult>>();
    const started = new Map<string, PromiseWithResolvers<void>>();
    const { client, sentCommands } = await connectMockClient((cmd) => {
      started.get(cmd)?.resolve();
      const gate = gates.get(cmd);
      return gate ? [gate.promise] : base(cmd);
    });
    const info = await client.probeDevice();
    sentCommands.length = 0;
    const img = new Blob([new Uint8Array(8)]);
    const slowGate = Promise.withResolvers<USBInTransferResult>();
    gates.set("getvar:slow", slowGate);
    const slowOp = client.runCommand("getvar:slow");
    await assert.rejects(client.runCommand("getvar:fast"), /busy/);
    await assert.rejects(client.downloadBlob(img), /busy/);
    await assert.rejects(client.updateSuper(img), /busy/);
    await assert.rejects(client.flashPartition("userdata", img, "active", info), /busy/);
    assert.deepEqual(sentCommands, ["getvar:slow"]);
    await client.close();
    await client.connect();
    gates.delete("getvar:slow");
    const epoch2Gate = Promise.withResolvers<USBInTransferResult>();
    gates.set("getvar:second", epoch2Gate);
    const secondOp = client.runCommand("getvar:second");
    slowGate.resolve(packet("OKAYstale"));
    await assert.rejects(slowOp, /no longer active|closed/i);
    await assert.rejects(client.runCommand("getvar:third"), /busy/);
    epoch2Gate.resolve(packet("OKAYfresh"));
    assert.equal((await secondOp).payload, "fresh");
    gates.delete("getvar:second");
    sentCommands.length = 0;
    const flashGate = Promise.withResolvers<USBInTransferResult>();
    const flashStarted = Promise.withResolvers<void>();
    gates.set("flash:userdata", flashGate);
    started.set("flash:userdata", flashStarted);
    const flashOp = client.flashPartition("userdata", img, "active", info);
    await flashStarted.promise;
    await assert.rejects(client.runCommand("getvar:product"), /busy/);
    flashGate.resolve(packet("OKAY"));
    await flashOp;
    const superGate = Promise.withResolvers<USBInTransferResult>();
    const superStarted = Promise.withResolvers<void>();
    gates.set("update-super:super", superGate);
    started.set("update-super:super", superStarted);
    const superOp = client.updateSuper(img);
    await superStarted.promise;
    await assert.rejects(client.runCommand("getvar:product"), /busy/);
    superGate.resolve(packet("OKAY"));
    await superOp;
  });
});
