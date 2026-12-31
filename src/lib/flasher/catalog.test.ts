// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CDN_BASE_URL, OFFICIAL_DOWNLOADS_URL, fetchDeviceReleaseBundle, fetchOfficialDevices,
} from "./catalog";
import type { OfficialDeviceSummary, OtaReleaseEntry } from "./types";

const FULL_MD5 = "4c55c36b8d6513547a934ccb9fcda0a7";
const VANILLA_MD5 = "88887777666655554444333322221111";
const DELTA_MD5 = "11112222333344445555666677778888";
const FIRMWARE_MD5 = "abcdef1234567890abcdef1234567890";
const BUILD_PREFIX = "axion-2.9-NOESIS-20261126-OFFICIAL";
const RAW_WIKI_BASE = "https://raw.githubusercontent.com/AxionAOSP/official_devices/main/Wiki";
const OTA_URLS = {
  gms: "https://example.invalid/OTA/GMS/cheetah.json",
  vanilla: "https://example.invalid/OTA/VANILLA/cheetah.json",
};

const cdnList = (codename: string) => `${CDN_BASE_URL}/api/list/${codename}`;
const makeCdnRow = (name: string, date: string, url = `/cheetah/${name}`) => ({ name, url, date });
const jsonRes = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
const mockJson = (data: unknown): Response =>
  Object.assign(new Response("{}", { status: 200 }), { json: async () => data });
const makeDevice = (codename: string, overrides: Partial<OfficialDeviceSummary> = {}) => ({
  codename, name: codename, brand: "Google", status: "active" as const,
  maintainer_ids: ["maintainer"], ...overrides,
});
const loadBundle = (
  codename: string, overrides: Partial<OfficialDeviceSummary> = {}, signal?: AbortSignal
) => fetchDeviceReleaseBundle(makeDevice(codename, overrides), signal);
const makeRelease = (overrides: Partial<OtaReleaseEntry> = {}): OtaReleaseEntry => ({
  datetime: 1795600000, filename: `${BUILD_PREFIX}-GMS-cheetah.zip`, id: FULL_MD5,
  romtype: "OFFICIAL", size: 2246807571, version: "2.9",
  url: `${CDN_BASE_URL}/cheetah/${BUILD_PREFIX}-GMS-cheetah.zip`, ...overrides,
});
function makeTrackedResponse(status: number) {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new Uint8Array([120]));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(stream, { status }), isCancelled: () => cancelled };
}
async function withMockFetch<T>(
  handler: typeof globalThis.fetch | ReadonlyMap<string, Response>, action: () => Promise<T>,
  fallback: () => Response = () => jsonRes({ files: [] })
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = typeof handler === "function"
    ? handler : async (input) => handler.get(String(input)) ?? fallback();
  try {
    return await action();
  } finally {
    globalThis.fetch = originalFetch;
  }
}
async function recordFetchUrls<T>(action: () => Promise<T>) {
  const urls: string[] = [];
  const result = await withMockFetch(async (input) => {
    urls.push(String(input));
    return jsonRes({ files: [] });
  }, action);
  return { result, urls };
}
async function withFastTimeouts<T>(action: (delays: number[]) => Promise<T>): Promise<T> {
  const [origSet, origClear] = [globalThis.setTimeout, globalThis.clearTimeout];
  const delays: number[] = [];
  const active = new Set<unknown>();
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const isRequestTimeout = typeof ms === "number" && ms >= 1000;
    if (isRequestTimeout) {
      delays.push(ms);
    }
    const id = origSet(cb, isRequestTimeout ? 15 : ms, ...args);
    if (isRequestTimeout) {
      active.add(id);
    }
    return id;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((id?: number) => {
    active.delete(id);
    origClear(id);
  }) as typeof globalThis.clearTimeout;
  try {
    const result = await action(delays);
    assert.equal(active.size, 0);
    return result;
  } finally {
    [globalThis.setTimeout, globalThis.clearTimeout] = [origSet, origClear];
  }
}
const assertRejectsAbort = (action: () => Promise<unknown>): Promise<void> =>
  assert.rejects(action, (err: unknown) =>
    typeof err === "object" && err !== null && "name" in err && err.name === "AbortError"
  );

describe("fetchOfficialDevices", () => {
  it("fetches, normalizes, and sorts official devices active-first", async () => {
    const payload = {
      devices: [
        makeDevice("panther", { name: "Pixel 7", status: "inactive" }),
        makeDevice("cheetah", { name: "Pixel 7 Pro", guide: "http://insecure.example/guide.md" }),
        makeDevice("__proto__", { name: "Blocked" }),
      ],
    };
    const routes = new Map([[OFFICIAL_DOWNLOADS_URL, jsonRes(payload)]]);
    const devices = await withMockFetch(
      routes, fetchOfficialDevices, () => new Response("unexpected", { status: 404 })
    );
    assert.deepEqual(devices.map((item) => item.codename), ["cheetah", "panther"]);
    assert.equal(devices[0]?.guide, undefined);
  });
  it("rejects non-OK status and malformed HTTP 200 device payloads", async () => {
    const failed = makeTrackedResponse(502);
    await withMockFetch(
      async () => failed.response, () => assert.rejects(() => fetchOfficialDevices(), /HTTP 502/)
    );
    assert.equal(failed.isCancelled(), true);
    const empty = await withMockFetch(async () => jsonRes({ devices: [] }), fetchOfficialDevices);
    assert.deepEqual(empty, []);
    const bad: unknown[] = [{ error: "unavailable" }, null, [], Object.create({ devices: [] })];
    for (const payload of bad) {
      await withMockFetch(
        async () => mockJson(payload), () => assert.rejects(fetchOfficialDevices, /malformed/i)
      );
    }
  });
  it("normalizes mid-flight custom abort reasons and post-response aborts", async () => {
    const [mid, post, body] = [new AbortController(), new AbortController(), new AbortController()];
    let seenSignal: AbortSignal | null | undefined;
    let fetchCount = 0;
    await withMockFetch(
      async (input, init) => {
        assert.equal(String(input), OFFICIAL_DOWNLOADS_URL);
        [fetchCount, seenSignal] = [fetchCount + 1, init?.signal];
        mid.abort("cancelled");
        throw new TypeError("network interrupted");
      },
      async () => {
        await assertRejectsAbort(() => fetchOfficialDevices(mid.signal));
        await assertRejectsAbort(() => fetchOfficialDevices(mid.signal));
      }
    );
    assert.deepEqual([seenSignal?.aborted, fetchCount], [true, 1]);
    const tracked = makeTrackedResponse(200);
    await withMockFetch(async () => {
      post.abort("cancelled");
      return tracked.response;
    }, () => assertRejectsAbort(() => fetchOfficialDevices(post.signal)));
    assert.equal(tracked.isCancelled(), true);
    const badJson = Object.assign(new Response("{}", { status: 200 }), {
      json: () => {
        body.abort("cancelled");
        return Promise.reject("cancelled");
      },
    });
    await withMockFetch(
      async () => badJson, () => assertRejectsAbort(() => fetchOfficialDevices(body.signal))
    );
  });
});

describe("fetchDeviceReleaseBundle", () => {
  it("combines GMS and VANILLA OTA manifests with delta and firmware fields", async () => {
    const gmsEntry = makeRelease({
      pre_incremental: "eng.axion.20260917", delta_id: DELTA_MD5, delta_size: 420000000,
      delta_url: `${CDN_BASE_URL}/cheetah/${BUILD_PREFIX}-GMS-cheetah-delta.zip`,
      firmware_id: FIRMWARE_MD5, firmware_partitions: ["bootloader", "radio"],
      firmware_url: `${CDN_BASE_URL}/cheetah/cheetah-firmware-ota.zip`,
    });
    const vanillaEntry = makeRelease({
      filename: `${BUILD_PREFIX}-VANILLA-cheetah.zip`, id: VANILLA_MD5,
      url: `${CDN_BASE_URL}/cheetah/${BUILD_PREFIX}-VANILLA-cheetah.zip`,
    });
    const routes = new Map([
      [OTA_URLS.gms, jsonRes({ response: [gmsEntry] })],
      [OTA_URLS.vanilla, jsonRes({ response: [vanillaEntry] })],
    ]);
    const b = await withMockFetch(routes, () => loadBundle("cheetah", { ota: OTA_URLS }));
    assert.equal(b.gmsReleases[0]?.delta_id, DELTA_MD5);
    assert.deepEqual(b.gmsReleases[0]?.firmware_partitions, ["bootloader", "radio"]);
    assert.equal(b.vanillaReleases[0]?.id, VANILLA_MD5);
  });
  it("categorizes CDN snapshots, deltas, firmware, fastboot, and newest partitions", async () => {
    const cdnFiles = [
      makeCdnRow(`${BUILD_PREFIX}-GMS-cheetah.zip`, "2026-11-26T10:00:00Z"),
      makeCdnRow(`${BUILD_PREFIX}-GMS-cheetah-delta.zip`, "2026-11-26T09:00:00Z"),
      makeCdnRow(`${BUILD_PREFIX}-GMS-cheetah-dev-delta.zip`, "2026-11-26T08:00:00Z"),
      makeCdnRow("cheetah-firmware-ota.zip", "2026-11-26T07:00:00Z"),
      makeCdnRow("cheetah-2.9-img.zip", "2026-11-26T06:00:00Z"),
      makeCdnRow("vendor_boot-old.img", "2026-10-01T00:00:00Z"),
      makeCdnRow("vendor_boot.img", "2026-11-26T05:00:00Z"),
      makeCdnRow("super_empty.img", "2026-11-26T04:00:00Z"),
    ];
    const routes = new Map([[cdnList("cheetah"), jsonRes({ files: cdnFiles })]]);
    const b = await withMockFetch(
      routes, () => loadBundle("cheetah"), () => new Response("", { status: 404 })
    );
    assert.deepEqual([
      b.cdnSnapshots.length, b.cdnDeltaPackages.length,
      b.cdnFirmwarePackages.length, b.cdnFastbootPackages.length,
    ], [1, 2, 1, 1]);
    assert.deepEqual(
      [b.cdnPartitionImages.vendor_boot?.name, b.cdnPartitionImages.super_empty?.name],
      ["vendor_boot.img", "super_empty.img"]
    );
  });
  it("skips guide fetches, keeps registry profiles, and enriches fallback from CDN", async () => {
    const gh = "https://github.com/AxionAOSP/official_devices/blob/main/Wiki/novadev.md";
    const cdnFiles = [
      makeCdnRow("boot.img", "2026-11-26T06:00:00Z", "/novadev/boot.img"),
      makeCdnRow("vendor_boot.img", "2026-11-26T05:00:00Z", "/novadev/vendor_boot.img"),
      makeCdnRow("super_empty.img", "2026-11-26T04:00:00Z", "/novadev/super_empty.img"),
    ];
    const seen: string[] = [];
    const mock: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      seen.push(url);
      return url.startsWith(`${CDN_BASE_URL}/api/list/`)
        ? jsonRes({ files: cdnFiles }) : new Response("", { status: 404 });
    };
    const fb = await withMockFetch(mock, () => loadBundle("novadev", { guide: gh }));
    assert.deepEqual(seen, [cdnList("novadev")]);
    assert.equal("guideMarkdown" in fb, false);
    assert.deepEqual(
      [fb.profile.source, fb.profile.supportsWipeSuper], ["generic-fallback", true]
    );
    assert.deepEqual(
      fb.profile.bootstrapPartitions.map((item) => item.partition).sort(), ["boot", "vendor_boot"]
    );
    const reg = await withMockFetch(
      mock, () => loadBundle("cheetah", { guide: `${RAW_WIKI_BASE}/cheetah.md` })
    );
    assert.deepEqual(seen, [cdnList("novadev"), cdnList("cheetah")]);
    assert.equal("guideMarkdown" in reg, false);
    assert.deepEqual([reg.profile.source, reg.profile.supportsWipeSuper], ["registry", false]);
    assert.deepEqual(
      reg.profile.bootstrapPartitions.map((item) => item.partition), ["vendor_boot"]
    );
  });
  it("supports 404 optional endpoints, cancels bodies, and falls back on CDN case", async () => {
    const [missV, upper] = [404, 404].map(makeTrackedResponse);
    const gmsRel = makeRelease({ filename: `${BUILD_PREFIX}-GMS-Galaxian.zip` });
    const lowerFiles = [makeCdnRow("super_empty.img", "2026-11-26T00:00:00Z", "super_empty.img")];
    const routes = new Map([
      [OTA_URLS.gms, jsonRes({ response: [gmsRel] })], [OTA_URLS.vanilla, missV.response],
      [cdnList("Galaxian"), upper.response], [cdnList("galaxian"), jsonRes({ files: lowerFiles })],
    ]);
    const b = await withMockFetch(routes, () => loadBundle("Galaxian", { ota: OTA_URLS }));
    assert.deepEqual([b.gmsReleases.length, b.vanillaReleases.length, b.cdnError], [1, 0, null]);
    assert.equal("guideMarkdown" in b, false);
    assert.equal(b.cdnPartitionImages.super_empty?.name, "super_empty.img");
    assert.ok(missV.isCancelled() && upper.isCancelled());
  });
  it("reports malformed CDN HTTP 200 JSON without hiding fallback outage", async () => {
    const bad: unknown[] = [{ error: "unavailable" }, null, [], Object.create({ files: [] })];
    for (const payload of bad) {
      const b = await withMockFetch(async () => mockJson(payload), () => loadBundle("cheetah"));
      assert.deepEqual(b.cdnFiles, []);
      assert.match(b.cdnError ?? "", /malformed/i);
    }
    const routes = new Map([
      [cdnList("Galaxian"), jsonRes({ error: "unavailable" })],
      [cdnList("galaxian"), new Response("", { status: 503 })],
    ]);
    const outage = await withMockFetch(routes, () => loadBundle("Galaxian"));
    assert.deepEqual(outage.cdnFiles, []);
    assert.match(outage.cdnError ?? "", /503/);
    assert.equal((await withMockFetch(new Map(), () => loadBundle("Galaxian"))).cdnError, null);
  });
  it("records CDN 503 outage and propagates AbortError without partial results", async () => {
    const cdnOutage = makeTrackedResponse(503);
    const outage = await withMockFetch(async () => cdnOutage.response, () => loadBundle("cheetah"));
    assert.ok(outage.cdnError?.includes("503"));
    assert.equal(cdnOutage.isCancelled(), true);
    const ctrl = new AbortController();
    const opts = { ota: OTA_URLS };
    let callsAfterAbort = 0;
    await withMockFetch(
      async (input, init) => {
        if (ctrl.signal.aborted) {
          callsAfterAbort += 1;
        }
        if (String(input) === OTA_URLS.gms) {
          return jsonRes({ response: [makeRelease()] });
        }
        ctrl.abort("cancelled");
        assert.equal(init?.signal?.aborted, true);
        throw "cancelled";
      },
      async () => {
        await assertRejectsAbort(() => loadBundle("cheetah", opts, ctrl.signal));
        await assertRejectsAbort(() => loadBundle("cheetah", opts, ctrl.signal));
      }
    );
    assert.equal(callsAfterAbort, 0);
  });
  it("degrades stalled OTA and CDN fetches on per-request timeout", async () => {
    await withFastTimeouts(async (delays) => {
      const stalled: typeof globalThis.fetch = async (input) =>
        String(input) === OTA_URLS.gms
          ? jsonRes({ response: [makeRelease()] }) : new Promise<Response>(() => undefined);
      const opts = { ota: OTA_URLS };
      const timed = await withMockFetch(stalled, () => loadBundle("cheetah", opts));
      assert.ok(delays.includes(15000));
      assert.deepEqual([timed.gmsReleases.length, timed.vanillaReleases.length], [1, 0]);
      assert.deepEqual(timed.cdnFiles, []);
      assert.match(timed.cdnError ?? "", /timed out/i);
      await withMockFetch(
        () => new Promise<Response>(() => undefined),
        () => assert.rejects(() => fetchOfficialDevices(), /timed out/i)
      );
    });
  });
  it("enforces codename bounds and skips fetch for invalid OTA URLs", async () => {
    const maxCode = "a".repeat(128);
    assert.deepEqual((await recordFetchUrls(() => loadBundle(maxCode))).urls, [cdnList(maxCode)]);
    const badNames = [
      "", "   ", "a".repeat(129), "../etc", "cheetah/../../secret",
      "foo..bar", "__proto__", "constructor", "cheetah?query=1", "cheetah\n",
    ];
    const badRes = await recordFetchUrls(async () => {
      for (const name of badNames) {
        await assert.rejects(() => loadBundle(name), /Invalid device codename/);
      }
    });
    assert.deepEqual(badRes.urls, []);
    const overUrl = `https://example.invalid/${"a".repeat(2025)}`;
    const exactUrl = `https://example.invalid/${"a".repeat(2024)}`;
    const badOpts = [
      { ota: { gms: "http://example.invalid/g", vanilla: "https://u:p@example.invalid/v" } },
      { ota: { gms: "not-a-url", vanilla: overUrl } },
    ];
    for (const opts of badOpts) {
      assert.deepEqual(
        (await recordFetchUrls(() => loadBundle("cheetah", opts))).urls, [cdnList("cheetah")]
      );
    }
    const okUrl = await recordFetchUrls(() => loadBundle("cheetah", { ota: { gms: exactUrl } }));
    assert.ok(okUrl.urls.includes(exactUrl));
  });
});
