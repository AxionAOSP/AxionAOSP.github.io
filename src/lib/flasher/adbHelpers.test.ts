// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { generateAdbKeyPair, type AdbKeyPair } from "./adbCrypto";
import {
  ADB_DEFAULT_MAX_DATA,
  AUTH_STORAGE_KEY,
  MAX_EMPTY_WRITES,
  countEmptyWrite,
  createEmptySession,
  loadOrCreateAdbKeyPair,
  resetAdbKeyPairCache,
} from "./adbHelpers";

let cachedTestKeyPromise: Promise<AdbKeyPair> | null = null;

function getTestKeyPair(): Promise<AdbKeyPair> {
  cachedTestKeyPromise ??= generateAdbKeyPair();
  return cachedTestKeyPromise;
}

function createMemoryStorage() {
  const data = new Map<string, string>();
  const counts = { setItem: 0 };
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      counts.setItem += 1;
      data.set(key, value);
    },
  } as unknown as Storage;
  return { storage, data, counts };
}

function withMockLocalStorage(
  descriptor: PropertyDescriptor, run: () => Promise<void>,
): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...descriptor });
  return run().finally(() => {
    if (original) {
      Object.defineProperty(globalThis, "localStorage", original);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
}

describe("adbHelpers", () => {
  afterEach(() => resetAdbKeyPairCache());

  it("initializes empty session state and enforces empty WRTE threshold", () => {
    const session = createEmptySession();
    assert.deepEqual(
      [
        session.iface,
        session.pendingIface,
        session.corrupted,
        session.maxData,
        session.banner.mode,
      ],
      [null, null, false, ADB_DEFAULT_MAX_DATA, "disconnected"],
    );
    assert.equal(countEmptyWrite(5, 16), 5);
    assert.equal(countEmptyWrite(MAX_EMPTY_WRITES - 1, 0), MAX_EMPTY_WRITES);
    assert.throws(() => countEmptyWrite(MAX_EMPTY_WRITES, 0), /empty WRTE/);
  });

  it("deduplicates concurrent key generation, persists once, and reuses warm cache", async () => {
    const { storage, data, counts } = createMemoryStorage();
    let generateCalls = 0;
    const realKey = await getTestKeyPair();
    const slowGenerator = async (): Promise<AdbKeyPair> => {
      generateCalls += 1;
      await Promise.resolve();
      return realKey;
    };
    await withMockLocalStorage({ value: storage }, async () => {
      const [first, second] = await Promise.all([
        loadOrCreateAdbKeyPair(slowGenerator), loadOrCreateAdbKeyPair(slowGenerator),
      ]);
      const warm = await loadOrCreateAdbKeyPair(slowGenerator);
      assert.deepEqual([generateCalls, counts.setItem], [1, 1]);
      assert.strictEqual(warm, first);
      assert.equal(first.privateKeyPem, second.privateKeyPem);
      assert.equal(data.get(AUTH_STORAGE_KEY), realKey.privateKeyPem);
      resetAdbKeyPairCache();
      const restored = await loadOrCreateAdbKeyPair(slowGenerator);
      assert.deepEqual([generateCalls, restored.fingerprint], [1, realKey.fingerprint]);
    });
  });

  it("ignores stale in-flight key after reset and recovers from corrupted PEM", async () => {
    const { storage, data, counts } = createMemoryStorage();
    const realKey = await getTestKeyPair();
    let resolvePending: ((key: AdbKeyPair) => void) | null = null;
    const pendingKey = new Promise<AdbKeyPair>((resolve) => {
      resolvePending = resolve;
    });
    let recoveryCalls = 0;
    await withMockLocalStorage({ value: storage }, async () => {
      const inFlight = loadOrCreateAdbKeyPair(() => pendingKey);
      resetAdbKeyPairCache();
      resolvePending?.(realKey);
      await inFlight;
      assert.deepEqual([counts.setItem, data.size], [0, 0]);
      data.set(AUTH_STORAGE_KEY, "corrupted-pem-data");
      const recovered = await loadOrCreateAdbKeyPair(async () => {
        recoveryCalls += 1;
        return realKey;
      });
      assert.deepEqual([recoveryCalls, counts.setItem], [1, 1]);
      assert.equal(recovered.fingerprint, realKey.fingerprint);
      assert.equal(data.get(AUTH_STORAGE_KEY), realKey.privateKeyPem);
    });
  });

  it("keeps key stored while generation is pending instead of overwriting it", async () => {
    const { storage, data, counts } = createMemoryStorage();
    const existingKey = await getTestKeyPair();
    const lateKey = await generateAdbKeyPair();
    const { promise: pendingKey, resolve: resolvePending } = Promise.withResolvers<AdbKeyPair>();
    await withMockLocalStorage({ value: storage }, async () => {
      const inFlight = loadOrCreateAdbKeyPair(() => pendingKey);
      data.set(AUTH_STORAGE_KEY, existingKey.privateKeyPem);
      resolvePending(lateKey);
      const resolved = await inFlight;
      assert.deepEqual([counts.setItem, resolved.fingerprint], [0, existingKey.fingerprint]);
      assert.equal(data.get(AUTH_STORAGE_KEY), existingKey.privateKeyPem);
      const warm = await loadOrCreateAdbKeyPair(async () => lateKey);
      assert.equal(warm.fingerprint, existingKey.fingerprint);
    });
  });

  it("falls back in memory when localStorage throws and clears failed generation", async () => {
    const realKey = await getTestKeyPair();
    let attempts = 0;
    const flakyGenerator = async (): Promise<AdbKeyPair> => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("entropy failure");
      }
      return realKey;
    };
    const throwBlocked = (): Storage => {
      throw new DOMException("blocked", "SecurityError");
    };
    await withMockLocalStorage({ get: throwBlocked }, async () => {
      await assert.rejects(loadOrCreateAdbKeyPair(flakyGenerator), /entropy failure/);
      const [first, second] = await Promise.all([
        loadOrCreateAdbKeyPair(flakyGenerator), loadOrCreateAdbKeyPair(flakyGenerator),
      ]);
      assert.equal(attempts, 2);
      assert.strictEqual(first, second);
    });
  });
});
