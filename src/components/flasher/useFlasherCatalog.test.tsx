// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act, StrictMode, useEffect, useRef } from "react";
import type { Root } from "react-dom/client";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { CDN_BASE_URL, OFFICIAL_DOWNLOADS_URL } from "@/lib/flasher/catalog";
import type {
  LiveDeviceInfo, LogEntry, OfficialDeviceSummary, OtaReleaseEntry,
} from "@/lib/flasher/types";
import { cleanupActiveTestDom, installTestDom, renderInAct } from "./domTestHarness";
import { buildFallbackLocalDevice, useFlasherCatalog } from "./useFlasherCatalog";
import type { FlasherCatalogQuery, UseFlasherCatalogOptions } from "./useFlasherCatalog";

type PendingFetch = readonly [
  AbortSignal | null | undefined,
  {
    resolve: (v: Response) => void;
    reject: (r?: unknown) => void;
  },
];
type BundleFrame = {
  bundleLoading: boolean;
  activeBundle: unknown;
  isBundleBlocked: boolean;
};
function deferFetch(list: PendingFetch[], signal?: AbortSignal | null): Promise<Response> {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  list.push([signal, { resolve, reject }]);
  return promise;
}
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const actAsync = (fn: () => void | Promise<unknown>) => act(async () => {
  await fn();
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  await promise;
});
function makeDevice(codename: string, name: string): OfficialDeviceSummary {
  return {
    codename,
    name,
    brand: "Google",
    status: "active",
    maintainer_ids: ["maint"],
    ota: {
      gms: `https://example.invalid/ota/GMS/${codename}.json`,
      vanilla: `https://example.invalid/ota/VANILLA/${codename}.json`,
    },
  };
}
function makeRelease(
  code: string, flv: "GMS" | "VANILLA", id: string, dt = "20261126"
): OtaReleaseEntry {
  return {
    datetime: 1795600000,
    id,
    romtype: "OFFICIAL",
    size: 2000000000,
    version: "2.9",
    filename: `axion-2.9-NOESIS-${dt}-OFFICIAL-${flv}-${code}.zip`,
    url: `${CDN_BASE_URL}/${code}/axion-2.9-NOESIS-${dt}-OFFICIAL-${flv}-${code}.zip`,
  };
}
async function withMockFetch<T>(
  handler: (url: string, signal?: AbortSignal | null) => Promise<Response>, run: () => Promise<T>
) {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input, init) => handler(String(input), init?.signal)) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = saved;
  }
}
function mountHook<R extends BundleFrame>(
  root: Root, useHook: (props: UseFlasherCatalogOptions) => R, inlineLog = false
) {
  const holder: { latest: R | null } = { latest: null };
  const refs = { mountedRef: { current: true }, isRunningRef: { current: false } };
  const logs: string[] = [];
  const frames: Array<readonly [boolean, boolean, boolean]> = [];
  const log = (lvl: LogEntry["level"], msg: string) => {
    logs.push(`${lvl}:${msg}`);
  };
  const Harness = (props: UseFlasherCatalogOptions) => {
    const appendLog = inlineLog ? (l: LogEntry["level"], m: string) => log(l, m) : props.appendLog;
    const next = useHook({ ...props, appendLog });
    useEffect(() => {
      holder.latest = next;
    });
    frames.push([next.bundleLoading, next.activeBundle !== null, next.isBundleBlocked]);
    return null;
  };
  const render = (devs: OfficialDeviceSummary[], query?: FlasherCatalogQuery, qs?: string) => {
    const node = <Harness initialDevices={devs} {...refs} appendLog={log} initialQuery={query} />;
    renderInAct(root, qs === undefined ? node
      : <SearchParamsContext.Provider value={new URLSearchParams(qs)}>{node}
        </SearchParamsContext.Provider>);
  };
  const state = (): R => {
    if (holder.latest === null) {
      throw new Error("Harness not rendered.");
    }
    return holder.latest;
  };
  return { ...refs, render, state, logs, frames };
}
function StrictCatalogCheck({ onCount }: { onCount: (count: number) => void }) {
  const mountedRef = useRef(true);
  const isRunningRef = useRef(false);
  const res = useFlasherCatalog({
    initialDevices: [], mountedRef, isRunningRef, appendLog: () => undefined });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  onCount(res.devices.length);
  return null;
}
const GALAXIAN = makeDevice("Galaxian", "Axion Phone");
const LYNX = makeDevice("lynx", "Pixel 7a");
const CHEETAH = makeDevice("cheetah", "Pixel 7 Pro");
const ORIOLE = makeDevice("oriole", "Pixel 6");
const GMS_NEW = makeRelease("Galaxian", "GMS", "11111111111111111111111111111111", "20261126");
const GMS_OLD = makeRelease("Galaxian", "GMS", "33333333333333333333333333333333", "20261120");
const GAL_VAN = makeRelease("Galaxian", "VANILLA", "44444444444444444444444444444444", "20261126");
const LYNX_VAN = makeRelease("lynx", "VANILLA", "22222222222222222222222222222222", "20261126");
const CUSTOM = makeRelease("Galaxian", "GMS", "99999999999999999999999999999999", "20261127");

describe("useFlasherCatalog", () => {
  afterEach(cleanupActiveTestDom);

  it("merges SearchParams over initialQuery fallback and handles URL updates", async () => {
    const { root } = installTestDom();
    await withMockFetch(async () => jsonRes({ files: [] }), async () => {
      const h = mountHook(root, useFlasherCatalog);
      const snap = () => [h.state().selectedDevice?.codename, h.state().mode, h.state().flavor];
      const fallback = { device: "lynx", mode: "local", flavor: "vanilla" };
      await actAsync(() => h.render([GALAXIAN, LYNX], fallback, "mode=OTA"));
      const first = snap();
      await actAsync(() => h.render([GALAXIAN, LYNX], fallback,
        "device=%20galaxian%20&mode=snapshot&flavor=gms"));
      assert.deepEqual([first, snap()],
        [["lynx", "ota-update", "VANILLA"], ["Galaxian", "cdn-snapshot", "GMS"]]);
    });
  });
  it("enforces codename length, control chars, traversal, and forbidden keys", async () => {
    const { root } = installTestDom();
    const ok128 = "a".repeat(128);
    const bad129 = "a".repeat(129);
    await withMockFetch(async () => jsonRes({ files: [] }), async () => {
      const h = mountHook(root, useFlasherCatalog);
      for (const bad of ["../etc", bad129, "lynx\u0000", "lynx\u007f",
        "constructor", "prototype", "__proto__"]) {
        h.render([GALAXIAN, makeDevice(ok128, "Max")],
          { device: bad, mode: "constructor", flavor: "__proto__" });
        assert.deepEqual([h.state().selectedDevice, h.state().mode, h.state().flavor],
          [null, "clean", "GMS"]);
      }
      const res: boolean[] = [];
      await actAsync(() => {
        res.push(
          h.state().selectDevice(bad129),
          h.state().selectDevice("constructor"),
          h.state().selectDevice("lynx\n"),
          h.state().selectDevice(ok128),
        );
      });
      assert.deepEqual([res, h.state().selectedDevice?.codename],
        [[false, false, false, true], ok128]);
    });
  });
  it("discards running query updates, preserves bundle on reload, and batches", async () => {
    const { root } = installTestDom();
    await withMockFetch(async (url) => jsonRes(url === OFFICIAL_DOWNLOADS_URL
      ? { devices: [{ ...GALAXIAN }, { ...LYNX }] } : { files: [] }), async () => {
      const h = mountHook(root, useFlasherCatalog);
      await actAsync(() => h.render([GALAXIAN, LYNX], undefined,
        "device=galaxian&mode=ota&flavor=vanilla"));
      h.isRunningRef.current = true;
      h.render([GALAXIAN, LYNX], undefined, "device=cheetah&mode=local&flavor=gms");
      act(() => h.state().autoSelectUsbDevice("lynx"));
      h.isRunningRef.current = false;
      await actAsync(() => assert.equal(h.state().selectDevice("lynx"), true));
      const kept = h.state().activeBundle;
      await act(async () => h.state().loadCatalog());
      const same = kept !== null && h.state().activeBundle === kept && !h.state().bundleLoading;
      const batch: boolean[] = [];
      await actAsync(() => {
        batch.push(
          h.state().selectDevice("galaxian"),
          h.state().selectDevice("lynx"),
          h.state().selectDevice("lynx"),
        );
      });
      assert.deepEqual([h.state().selectedDevice?.codename, h.state().mode, h.state().flavor,
        same, batch], ["lynx", "ota-update", "VANILLA", true, [true, true, false]]);
    });
  });
  it("builds fallback local device from codename, product, or local default", () => {
    const pair = (live: LiveDeviceInfo | null) => [
      buildFallbackLocalDevice(live).codename, buildFallbackLocalDevice(live).name];
    const mk = (codename: string, product: string) => ({ codename, product }) as LiveDeviceInfo;
    assert.deepEqual([pair(null), pair(mk("  cheetah  ", "   ")), pair(mk("  ", " lynx ")),
      pair(mk("", ""))], [["local", "Local Device"], ["cheetah", "Local Device"],
      ["lynx", "lynx"], ["local", "Local Device"]]);
  });
  it("guards loadCatalog while running, cancels stale fetches, preserves errors", async () => {
    const { root } = installTestDom();
    const calls: PendingFetch[] = [];
    await withMockFetch(async (url, signal) => (url === OFFICIAL_DOWNLOADS_URL
      ? deferFetch(calls, signal) : jsonRes({ files: [] })), async () => {
      const h = mountHook(root, useFlasherCatalog);
      let load!: Promise<void>;
      const startLoad = () => act(() => {
        load = h.state().loadCatalog();
      });
      const settle = (i: number, res: Response) => actAsync(() => {
        calls[i][1].resolve(res);
        return load;
      });
      h.render([], { device: "galaxian" });
      startLoad();
      await actAsync(() => calls[0][1].resolve(jsonRes({ devices: [LYNX] })));
      assert.deepEqual([calls[0][0]?.aborted, calls[1][0]?.aborted, h.state().devices.length,
        h.state().devicesLoading], [true, false, 0, true]);
      await settle(1, jsonRes({ devices: [GALAXIAN, LYNX] }));
      h.isRunningRef.current = true;
      await act(async () => h.state().loadCatalog());
      h.isRunningRef.current = false;
      startLoad();
      h.isRunningRef.current = true;
      await settle(2, jsonRes({ devices: [LYNX] }));
      assert.deepEqual([h.state().selectedDevice?.codename, calls.length,
        h.state().devices.length, h.state().devicesLoading], ["Galaxian", 3, 2, false]);
      h.isRunningRef.current = false;
      startLoad();
      await settle(3, new Response("down", { status: 503 }));
      assert.ok(h.state().devicesError?.includes("HTTP 503") && h.state().devices.length === 2);
      startLoad();
      h.mountedRef.current = false;
      act(() => root.unmount());
      assert.equal(calls[4][0]?.aborted, true);
    });
  });
  it("syncs initialDevices transitions, running mounts, and StrictMode", async () => {
    const { root } = installTestDom();
    const calls: PendingFetch[] = [];
    await withMockFetch(async (url, signal) => (url === OFFICIAL_DOWNLOADS_URL
      ? deferFetch(calls, signal) : jsonRes({ files: [] })), async () => {
      const h = mountHook(root, useFlasherCatalog);
      h.render([]);
      await actAsync(() => h.render([LYNX]));
      const copied = h.state().devices.map((d) => d.codename);
      assert.deepEqual([calls[0][0]?.aborted, h.state().devicesLoading, copied],
        [true, false, ["lynx"]]);
      let load!: Promise<void>;
      act(() => {
        load = h.state().loadCatalog();
      });
      await actAsync(() => {
        calls[1][1].resolve(new Response("down", { status: 503 }));
        return load;
      });
      assert.ok(h.state().devicesError?.includes("HTTP 503"));
      h.render([]);
      const midState = [h.state().devicesLoading, h.state().devicesError];
      await actAsync(() => calls[2][1].resolve(jsonRes({ devices: [CHEETAH] })));
      assert.deepEqual([midState, h.state().devicesLoading,
        h.state().devices.map((d) => d.codename)], [[true, null], false, ["cheetah"]]);
    });
    const skipped: PendingFetch[] = [];
    await withMockFetch(async (url, signal) => (url === OFFICIAL_DOWNLOADS_URL
      ? deferFetch(skipped, signal) : jsonRes({ files: [] })), async () => {
      const h = mountHook(root, useFlasherCatalog);
      h.isRunningRef.current = true;
      await actAsync(() => h.render([]));
      assert.deepEqual([skipped.length, h.state().devicesLoading], [0, false]);
    });
    let strictDevs = 0;
    await withMockFetch(async () => jsonRes({ devices: [GALAXIAN] }), async () => {
      await actAsync(() => renderInAct(root,
        <StrictMode><StrictCatalogCheck onCount={(n) => {
          strictDevs = n;
        }} /></StrictMode>));
      assert.equal(strictDevs, 1);
    });
  });
  it("avoids inline appendLog loops, stale frames, and logs refresh errors", async () => {
    const { root } = installTestDom();
    const pending: PendingFetch[] = [];
    let lynxCalls = 0;
    let fail = false;
    const flaky: OfficialDeviceSummary = Object.defineProperty({ ...LYNX }, "ota", { get: () => {
      if (fail) {
        throw new Error("Manifest corrupted");
      }
      return LYNX.ota;
    } });
    await withMockFetch(async (url, signal) => (url.toLowerCase().includes("galaxian")
      ? deferFetch(pending, signal) : url.includes("/ota/VANILLA/lynx.json")
        ? ((lynxCalls += 1), jsonRes({ response: [LYNX_VAN] })) : jsonRes({ files: [] })),
    async () => {
      const h = mountHook(root, useFlasherCatalog, true);
      h.render([GALAXIAN, flaky]);
      act(() => h.state().setMode("local-package"));
      h.frames.length = 0;
      act(() => assert.equal(h.state().selectDevice("galaxian"), true));
      const f1 = h.frames[0];
      await actAsync(() => assert.equal(h.state().selectDevice("lynx"), true));
      await actAsync(() => h.render([GALAXIAN, flaky]));
      h.isRunningRef.current = true;
      act(() => h.state().refreshBundle());
      h.isRunningRef.current = false;
      h.frames.length = 0;
      await actAsync(() => h.state().refreshBundle());
      const f2 = h.frames[0];
      fail = true;
      await actAsync(() => h.state().refreshBundle());
      assert.deepEqual([f1, f2, pending.length > 0 && pending.every(([s]) => s?.aborted),
        lynxCalls, h.state().flavor, h.state().activeBundle?.cdnError, h.state().bundleLoading,
        h.logs], [[true, false, true], [true, false, true], true, 2, "VANILLA",
        "Manifest corrupted", false, ["error:Manifest corrupted"]]);
    });
  });
  it("resolves selectedRelease across flavors and refreshes and resets on switch", async () => {
    const { root } = installTestDom();
    let gmsList = [GMS_NEW, GMS_OLD];
    await withMockFetch(async (url) => jsonRes(url.includes("/ota/GMS/Galaxian.json")
      ? { response: gmsList } : url.includes("/ota/VANILLA/Galaxian.json")
        ? { response: [GAL_VAN] } : url.includes("/api/list/Galaxian")
          ? { files: [{ name: "boot.img", url: "/Galaxian/boot.img", date: "2026" }] }
          : { files: [] }), async () => {
      const h = mountHook(root, useFlasherCatalog);
      h.render([GALAXIAN, LYNX]);
      await actAsync(() => h.state().autoSelectUsbDevice("  GALAXIAN  "));
      act(() => h.state().setSelectedRelease(GMS_OLD));
      const picked = h.state().effectiveRelease?.id;
      act(() => h.state().setFlavor("VANILLA"));
      const vanId = h.state().effectiveRelease?.id;
      act(() => h.state().setFlavor("GMS"));
      await actAsync(() => h.state().refreshBundle());
      const keptId = h.state().effectiveRelease?.id;
      gmsList = [GMS_NEW];
      await actAsync(() => h.state().refreshBundle());
      const bootFile = h.state().activeBundle?.cdnFiles[0] ?? null;
      assert.deepEqual([picked, vanId, keptId, h.state().effectiveRelease?.id, bootFile !== null],
        [GMS_OLD.id, GAL_VAN.id, GMS_OLD.id, GMS_NEW.id, true]);
      act(() => {
        h.state().setSelectedCdnFile(bootFile);
        h.state().setCustomReleaseOverride(CUSTOM);
        h.state().setWipeSuper(true);
        h.state().setSlotOverride("a");
        h.state().setIncludeFirmwareOta(true);
        h.state().setFailedDeltaIds(new Set(["delta1"]));
      });
      const prev = [h.state().effectiveRelease?.id, h.state().activeCdnFile?.name];
      await actAsync(() => h.state().autoSelectUsbDevice(" LYNX "));
      const e = h.state();
      assert.deepEqual([prev, e.selectedDevice?.codename, e.customReleaseOverride, e.activeCdnFile,
        e.wipeSuper, e.slotOverride, e.includeFirmwareOta, e.failedDeltaIds.size],
      [[CUSTOM.id, "boot.img"], "lynx", null, null, false, "auto", false, 0]);
    });
  });
  it("syncs USB codename/product fallback dynamically without ?device=", async () => {
    const { root } = installTestDom();
    const pending: PendingFetch[] = [];
    await withMockFetch(async (url, signal) => (url === OFFICIAL_DOWNLOADS_URL
      ? deferFetch(pending, signal) : jsonRes({ files: [] })), async () => {
      const h = mountHook(root, useFlasherCatalog);
      h.render([]);
      act(() => h.state().autoSelectUsbDevice("lynx_v2", "lynx"));
      await actAsync(() => pending[0][1].resolve(jsonRes({ devices: [CHEETAH, LYNX] })));
      const afterEmpty = [h.state().requestedDevice, h.state().selectedDevice?.codename];
      const keptBundle = h.state().activeBundle;
      act(() => {
        h.state().setSelectedRelease(LYNX_VAN);
        h.state().setCustomReleaseOverride(CUSTOM);
        h.state().setWipeSuper(true);
        h.state().setSlotOverride("b");
        h.state().setIncludeFirmwareOta(true);
        h.state().setFailedDeltaIds(new Set(["d1"]));
      });
      await actAsync(() => h.state().autoSelectUsbDevice("lynx_v2", "lynx"));
      const afterReselect = [h.state().activeBundle === keptBundle, h.state().wipeSuper,
        h.state().slotOverride, h.state().includeFirmwareOta,
        h.state().customReleaseOverride?.id, h.state().failedDeltaIds.size];
      const viaSelect = h.state().selectDevice("lynx");
      assert.deepEqual([afterReselect, viaSelect, h.state().wipeSuper, h.state().slotOverride],
        [[true, true, "b", true, CUSTOM.id, 1], false, true, "b"]);
      await actAsync(() => h.state().autoSelectUsbDevice("cheetah"));
      const afterCheetah = [h.state().requestedDevice, h.state().selectedDevice?.codename];
      act(() => {
        h.state().setWipeSuper(true);
        h.state().setSlotOverride("b");
      });
      await actAsync(() => h.state().autoSelectUsbDevice("larry", "other"));
      const afterLarry = [h.state().requestedDevice, h.state().selectedDevice,
        h.state().wipeSuper, h.state().slotOverride];
      await actAsync(() => h.state().autoSelectUsbDevice(""));
      h.isRunningRef.current = true;
      await actAsync(() => h.state().autoSelectUsbDevice("cheetah"));
      assert.deepEqual([afterEmpty, afterCheetah, afterLarry, h.state().selectedDevice],
        [[null, "lynx"], [null, "cheetah"], [null, null, false, "auto"], null]);
    });
  });
  it("locks official ?device= selection against mismatched USB devices", async () => {
    const { root } = installTestDom();
    await withMockFetch(async () => jsonRes({ files: [] }), async () => {
      const h = mountHook(root, useFlasherCatalog);
      await actAsync(() => h.render([CHEETAH, ORIOLE], undefined, "device=cheetah&flavor=vanilla"));
      const keptBundle = h.state().activeBundle;
      act(() => {
        h.state().setWipeSuper(true);
        h.state().setSlotOverride("b");
      });
      await actAsync(() => h.state().autoSelectUsbDevice("larry"));
      await actAsync(() => h.state().autoSelectUsbDevice("oriole"));
      await actAsync(() => h.state().autoSelectUsbDevice("oriole", "CHEETAH"));
      await actAsync(() => h.state().autoSelectUsbDevice(""));
      const s = h.state();
      assert.deepEqual([s.requestedDevice?.codename, s.selectedDevice?.codename, s.flavor,
        s.wipeSuper, s.slotOverride, keptBundle !== null && s.activeBundle === keptBundle],
      ["cheetah", "cheetah", "VANILLA", true, "b", true]);
    });
  });
  it("preserves official ?device= when mismatched USB arrives before catalog loads", async () => {
    const { root } = installTestDom();
    const pending: PendingFetch[] = [];
    await withMockFetch(async (url, signal) => (url === OFFICIAL_DOWNLOADS_URL
      ? deferFetch(pending, signal) : jsonRes({ files: [] })), async () => {
      const h = mountHook(root, useFlasherCatalog);
      h.render([], undefined, "device=cheetah");
      act(() => h.state().autoSelectUsbDevice("larry"));
      act(() => h.state().autoSelectUsbDevice("oriole"));
      act(() => h.state().autoSelectUsbDevice("larry", "CHEETAH"));
      await actAsync(() => pending[0][1].resolve(jsonRes({ devices: [CHEETAH, ORIOLE] })));
      assert.deepEqual([h.state().requestedDevice?.codename, h.state().selectedDevice?.codename],
        ["cheetah", "cheetah"]);
    });
  });
  it("allows dynamic USB selection when ?device= is absent from loaded catalog", async () => {
    const { root } = installTestDom();
    await withMockFetch(async () => jsonRes({ files: [] }), async () => {
      const h = mountHook(root, useFlasherCatalog);
      await actAsync(() => h.render([CHEETAH, ORIOLE], undefined, "device=missing"));
      const initial = [h.state().requestedDevice, h.state().selectedDevice];
      await actAsync(() => h.state().autoSelectUsbDevice("cheetah"));
      const matched = [h.state().requestedDevice, h.state().selectedDevice?.codename];
      await actAsync(() => h.state().autoSelectUsbDevice("larry"));
      assert.deepEqual([initial, matched, h.state().selectedDevice],
        [[null, null], [null, "cheetah"], null]);
    });
  });
  it("resets when unresolved fallback codenames change on an empty catalog", async () => {
    const { root } = installTestDom();
    const pending: PendingFetch[] = [];
    await withMockFetch(async (url, signal) => (url === OFFICIAL_DOWNLOADS_URL
      ? deferFetch(pending, signal) : jsonRes({ files: [] })), async () => {
      const h = mountHook(root, useFlasherCatalog);
      h.render([]);
      act(() => h.state().autoSelectUsbDevice("foo", "bar"));
      act(() => {
        h.state().setWipeSuper(true);
        h.state().setSlotOverride("b");
      });
      act(() => h.state().autoSelectUsbDevice("baz"));
      assert.deepEqual([h.state().wipeSuper, h.state().slotOverride], [false, "auto"]);
    });
  });
});
