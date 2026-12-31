// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { cleanupStaleOpfsTempFiles, downloadPackageWithVerify } from "./opfsDownload";
import type { DownloadPackageOptions } from "./opfsDownload";
import type { TransferProgress } from "./types";

const TEST_URL = "https://example.invalid/pkg.bin";

function createMockOpfs(
  initial: readonly string[] = [],
  hooks: {
    onClose?: () => void;
    onGetFile?: () => void;
  } = {}
) {
  const files = new Map<string, Uint8Array<ArrayBuffer>[]>(initial.map((n) => [n, []]));
  const state = {
    files,
    removed: [] as string[],
    closedCount: 0,
    abortedCount: 0,
    directory: {
      async *keys() {
        for (const name of files.keys()) {
          yield name;
        }
      },
      async getFileHandle(name: string) {
        if (!files.has(name)) {
          files.set(name, []);
        }
        return {
          createWritable: async () => ({
            write: async (chunk: Uint8Array<ArrayBuffer>) => {
              files.get(name)?.push(new Uint8Array(chunk));
            },
            close: async () => {
              state.closedCount += 1;
              hooks.onClose?.();
            },
            abort: async () => {
              state.abortedCount += 1;
            },
          }),
          getFile: async () => {
            hooks.onGetFile?.();
            return new Blob(files.get(name) ?? []);
          },
        };
      },
      removeEntry: async (name: string) => {
        files.delete(name);
        state.removed.push(name);
      },
    },
  };
  return state;
}

interface MockLockRecord {
  name: string;
  mode: string;
  ifAvailable: boolean;
}

interface MockLockOptions {
  mode?: "shared" | "exclusive";
  ifAvailable?: boolean;
}

interface MockLockHandle {
  name: string;
  mode: string;
}

function createMockLocks() {
  const shared = new Map<string, number>();
  const exclusive = new Set<string>();
  const requests: MockLockRecord[] = [];
  const releaseLockCount = (name: string, mode: string) => {
    if (mode !== "shared") {
      exclusive.delete(name);
      return;
    }
    const next = (shared.get(name) ?? 1) - 1;
    if (next === 0) {
      shared.delete(name);
    } else {
      shared.set(name, next);
    }
  };
  const locks = {
    async request(
      name: string,
      options: MockLockOptions,
      callback: (lock: MockLockHandle | null) => Promise<unknown> | unknown
    ) {
      const mode = options.mode ?? "exclusive";
      const ifAvailable = Boolean(options.ifAvailable);
      requests.push({ name, mode, ifAvailable });
      const busy = mode === "shared"
        ? exclusive.has(name)
        : exclusive.has(name) || (shared.get(name) ?? 0) > 0;
      if (busy && ifAvailable) {
        return await callback(null);
      }
      if (busy) {
        throw new Error(`Unexpected lock contention for ${name}.`);
      }
      if (mode === "shared") {
        shared.set(name, (shared.get(name) ?? 0) + 1);
      } else {
        exclusive.add(name);
      }
      try {
        return await callback({ name, mode });
      } finally {
        releaseLockCount(name, mode);
      }
    },
  };
  return { locks, shared, exclusive, requests };
}

async function withEnv<T>(
  patches: {
    fetch?: typeof globalThis.fetch;
    navigator?: unknown;
    opfs?: { directory: unknown };
    locks?: unknown;
    perfNow?: () => number;
    dateNow?: () => number;
  },
  run: () => Promise<T>
): Promise<T> {
  const [origFetch, origPerf, origDate] = [globalThis.fetch, performance.now, Date.now];
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    if (patches.fetch) {
      globalThis.fetch = patches.fetch;
    }
    const nav = patches.opfs
      ? {
          storage: { getDirectory: async () => patches.opfs?.directory },
          ...("locks" in patches ? { locks: patches.locks } : {}),
        }
      : ("navigator" in patches ? patches.navigator : {});
    Object.defineProperty(globalThis, "navigator", {
      value: nav,
      configurable: true,
      writable: true,
    });
    if (patches.perfNow) {
      performance.now = patches.perfNow;
    }
    if (patches.dateNow) {
      Date.now = patches.dateNow;
    }
    return await run();
  } finally {
    [globalThis.fetch, performance.now, Date.now] = [origFetch, origPerf, origDate];
    if (origNav) {
      Object.defineProperty(globalThis, "navigator", origNav);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  }
}

function chunkedRes(chunks: readonly string[], headers?: Record<string, string>): Response {
  const encoded = chunks.map((p) => new TextEncoder().encode(p));
  const total = encoded.reduce((sum, p) => sum + p.byteLength, 0);
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const part of encoded) {
        ctrl.enqueue(part);
      }
      ctrl.close();
    },
  });
  return new Response(stream, { headers: headers ?? { "content-length": `${total}` } });
}

function download(options: Omit<DownloadPackageOptions, "url">) {
  return downloadPackageWithVerify({ url: TEST_URL, ...options });
}

async function assertAborted(run: () => Promise<unknown>): Promise<void> {
  await assert.rejects(run, (e: unknown) => e instanceof DOMException && e.name === "AbortError");
}

describe("downloadPackageWithVerify", () => {
  it("verifies MD5 with Blob and OPFS sinks and skips MD5 when omitted", async () => {
    const payload = "axion-ota-payload-chunked";
    const md5 = createHash("md5").update(payload).digest("hex");
    const fetchChunks = async () => chunkedRes(["axion-ota-", "payload-chunked"]);
    await withEnv({ fetch: fetchChunks }, async () => {
      const res = await download({ filename: "rom.zip", expectedMd5: md5.toUpperCase() });
      assert.deepEqual([res.cachedInOpfs, res.md5, await res.blob.text()], [false, md5, payload]);
      await res.cleanup();
      const plain = await download({ filename: "nohash.img" });
      assert.deepEqual([plain.md5, await plain.blob.text()], ["", payload]);
    });
    const opfs = createMockOpfs();
    await withEnv({ opfs, fetch: fetchChunks }, async () => {
      const res = await download({ filename: "boot.img", expectedMd5: md5 });
      const actual = [res.cachedInOpfs, res.md5, opfs.closedCount, opfs.abortedCount];
      assert.deepEqual([...actual, await res.blob.text()], [true, md5, 1, 0, payload]);
      await res.cleanup();
    });
    assert.deepEqual([opfs.files.size, opfs.removed.length], [0, 1]);
  });

  it("rejects MD5 mismatch and truncated transfers with OPFS cleanup", async () => {
    const [opfs, badMd5] = [createMockOpfs(), "00000000000000000000000000000000"];
    await withEnv({ opfs, fetch: async () => chunkedRes(["corrupted"]) }, () =>
      assert.rejects(() => download({ filename: "bad.zip", expectedMd5: badMd5 }), /MD5 checksum/));
    const trunc = async () => chunkedRes(["short"], { "content-length": "50" });
    await withEnv({ opfs, fetch: trunc }, () =>
      assert.rejects(() => download({ filename: "cut.img" }), /Truncated/));
    const stats = [opfs.closedCount, opfs.abortedCount, opfs.files.size, opfs.removed.length];
    assert.deepEqual(stats, [0, 2, 0, 2]);
  });

  it("handles Content-Encoding with Content-Length and sanitizes expectedSize", async () => {
    const body = "decoded-image-bytes";
    const gzip = async () =>
      chunkedRes([body], { "content-length": "4", "content-encoding": "gzip" });
    await withEnv({ fetch: gzip }, async () => {
      for (const [size, total] of [[19, 19], [-5, 0], [Number.NaN, 0], [Infinity, 0]]) {
        const ev: TransferProgress[] = [];
        const res = await download({
          filename: "b", expectedSize: size, onProgress: (p) => ev.push(p),
        });
        assert.deepEqual([await res.blob.text(), ev.at(-1)?.totalBytes], [body, total]);
      }
    });
    const id = async () =>
      chunkedRes(["short"], { "content-length": "99", "content-encoding": "identity" });
    await withEnv({ fetch: id }, () =>
      assert.rejects(() => download({ filename: "id.img" }), /Truncated/));
  });

  it("accepts payload larger than Content-Length without Content-Encoding", async () => {
    const body = "cross-origin-decoded-image";
    const md5 = createHash("md5").update(body).digest("hex");
    const fetch = async () => chunkedRes([body], { "content-length": "8" });
    const res = await withEnv({ fetch }, () => download({ filename: "c.img", expectedMd5: md5 }));
    assert.deepEqual([await res.blob.text(), res.md5], [body, md5]);
  });

  it("cancels non-OK body and cleans up OPFS across all abort stages", async () => {
    let cancelled = false;
    const errStream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await withEnv({ fetch: async () => new Response(errStream, { status: 404 }) }, () =>
      assert.rejects(() => download({ filename: "missing.zip" }), /HTTP 404/));
    assert.equal(cancelled, true);

    for (const stage of ["close", "getFile"] as const) {
      const ctrl = new AbortController();
      const opfs = createMockOpfs([], stage === "close"
        ? { onClose: () => ctrl.abort() } : { onGetFile: () => ctrl.abort() });
      await withEnv({ opfs, fetch: async () => chunkedRes(["payload"]) }, () =>
        assertAborted(() => download({ filename: `${stage}.zip`, signal: ctrl.signal })));
      const stats = [opfs.closedCount, opfs.abortedCount, opfs.files.size, opfs.removed.length];
      assert.deepEqual(stats, [1, 0, 0, 1]);
    }

    for (const closeOnAbort of [false, true]) {
      const [ctrl, opfs] = [new AbortController(), createMockOpfs()];
      const stream = new ReadableStream<Uint8Array>({
        pull(s) {
          ctrl.abort();
          if (closeOnAbort) {
            s.close();
          } else {
            s.enqueue(new TextEncoder().encode("part1"));
          }
        },
      }, { highWaterMark: 0 });
      await withEnv({ opfs, fetch: async () => new Response(stream, { status: 200 }) }, () =>
        assertAborted(() => download({ filename: "abort.zip", signal: ctrl.signal })));
      assert.deepEqual([opfs.abortedCount, opfs.files.size, opfs.removed.length], [1, 0, 1]);
    }
  });

  it("uses monotonic performance.now, clamps speed at 0ms, and caps percent at 100", async () => {
    const [perfTicks, wallTicks] = [[1000, 1000, 1020, 1080, 1090, 1100], [9000, 5000, 1000]];
    let [pIdx, wIdx] = [0, 0];
    const events: TransferProgress[] = [];
    await withEnv({
      perfNow: () => perfTicks[Math.min(pIdx++, perfTicks.length - 1)],
      dateNow: () => wallTicks[Math.min(wIdx++, wallTicks.length - 1)],
      fetch: async () => chunkedRes(["aaaa", "bbbb", "cccc", "dddd"]),
    }, () => download({ filename: "prog.bin", onProgress: (p) => events.push(p) }));
    const got = events.map((e) => [e.transferredBytes, e.percent, e.bytesPerSecond]);
    assert.deepEqual(got, [[4, 25, 4000], [12, 75, 150], [16, 100, 160]]);
    assert.equal(Number.isFinite(events[0].bytesPerSecond), true);

    const overflow: TransferProgress[] = [];
    await withEnv({ fetch: async () => chunkedRes(["aaaaaa", "bbbbbb"], {}) }, () =>
      download({ filename: "over.bin", expectedSize: 4, onProgress: (p) => overflow.push(p) }));
    assert.deepEqual([overflow.at(-1)?.transferredBytes, overflow.at(-1)?.percent], [12, 100]);
  });

  it("falls back to Blob when navigator.storage throws SecurityError synchronously", async () => {
    const deny = () => {
      throw new DOMException("denied", "SecurityError");
    };
    const blocked: unknown[] = [
      { storage: { getDirectory: deny } }, Object.defineProperty({}, "storage", { get: deny }),
    ];
    for (const navigator of blocked) {
      await withEnv({ navigator, fetch: async () => chunkedRes(["ok"]) }, async () => {
        await cleanupStaleOpfsTempFiles();
        const res = await download({ filename: "safe.img" });
        assert.deepEqual([res.cachedInOpfs, await res.blob.text()], [false, "ok"]);
      });
    }
  });
});

describe("cleanupStaleOpfsTempFiles", () => {
  it("removes stale axion- entries while preserving non-axion and active entries", async () => {
    const opfs = createMockOpfs(["axion-1-old.zip", "keep.bin", "notes.txt"]);
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(new TextEncoder().encode("live-data"));
          await cleanupStaleOpfsTempFiles();
          assert.deepEqual([opfs.files.has("axion-1-old.zip"), opfs.files.size], [false, 3]);
          return;
        }
        controller.close();
      },
    }, { highWaterMark: 0 });
    await withEnv({ opfs, fetch: async () => new Response(stream, { status: 200 }) }, async () => {
      const res = await download({ filename: "live.img" });
      opfs.files.set("axion-2-old.img", []);
      await cleanupStaleOpfsTempFiles();
      assert.deepEqual([opfs.files.has("axion-2-old.img"), opfs.files.size], [false, 3]);
      assert.equal(await res.blob.text(), "live-data");
      await res.cleanup();
    });
    assert.deepEqual([...opfs.files.keys()].sort(), ["keep.bin", "notes.txt"]);
    assert.deepEqual(opfs.removed.slice(0, 2).sort(), ["axion-1-old.zip", "axion-2-old.img"]);
  });

  it("guards active entries across tabs with Web Locks and releases on cleanup", async () => {
    const opfs = createMockOpfs(["axion-tab-a.zip", "axion-stale.img", "keep.bin"]);
    const webLocks = createMockLocks();
    let releaseTabA!: () => void;
    const tabAHeld = new Promise<void>((resolve) => {
      releaseTabA = resolve;
    });
    const tabARequest = webLocks.locks.request(
      "axion-opfs:axion-tab-a.zip",
      { mode: "shared" },
      () => tabAHeld
    );
    await withEnv({
      opfs, locks: webLocks.locks, fetch: async () => chunkedRes(["live-tab-b"]),
    }, async () => {
      const res = await download({ filename: "tab-b.img" });
      assert.equal(webLocks.shared.size, 2);
      await cleanupStaleOpfsTempFiles();
      assert.equal(opfs.files.has("axion-tab-a.zip"), true);
      assert.equal(opfs.files.has("axion-stale.img"), false);
      assert.equal(opfs.files.size, 3);
      assert.equal(await res.blob.text(), "live-tab-b");
      const lockCheck = webLocks.requests.find((r) => r.name === "axion-opfs:axion-tab-a.zip"
        && r.mode === "exclusive");
      assert.deepEqual(lockCheck, {
        name: "axion-opfs:axion-tab-a.zip", mode: "exclusive", ifAvailable: true,
      });
      await res.cleanup();
      await res.cleanup();
      assert.equal(webLocks.shared.size, 1);
      releaseTabA();
      await tabARequest;
      await cleanupStaleOpfsTempFiles();
      assert.equal(opfs.files.has("axion-tab-a.zip"), false);
    });
    assert.deepEqual([webLocks.shared.size, webLocks.exclusive.size], [0, 0]);
    assert.deepEqual([...opfs.files.keys()], ["keep.bin"]);
  });

  it("releases Web Locks on verification failure and falls back when locks fail", async () => {
    const opfs = createMockOpfs(["axion-locked.img"]);
    const webLocks = createMockLocks();
    await withEnv({
      opfs, locks: webLocks.locks,
      fetch: async () => chunkedRes(["short"], { "content-length": "50" }),
    }, () => assert.rejects(() => download({ filename: "cut.img" }), /Truncated/));
    assert.deepEqual([webLocks.shared.size, opfs.closedCount, opfs.abortedCount], [0, 0, 1]);

    const denySync = {
      request() {
        throw new DOMException("denied", "SecurityError");
      },
    };
    const denyAsync = {
      request: async () => {
        throw new DOMException("denied", "SecurityError");
      },
    };
    for (const locks of [denySync, denyAsync]) {
      await withEnv({ opfs, locks, fetch: async () => chunkedRes(["ok"]) }, async () => {
        await cleanupStaleOpfsTempFiles();
        assert.equal(opfs.files.has("axion-locked.img"), true);
        const res = await download({ filename: "fallback.img" });
        assert.deepEqual([res.cachedInOpfs, await res.blob.text()], [false, "ok"]);
      });
    }
    assert.deepEqual([...opfs.files.keys()], ["axion-locked.img"]);
  });
});
