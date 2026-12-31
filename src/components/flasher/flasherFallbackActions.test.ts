// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyDeltaFallback,
  dispatchRecoveryAction,
  type DeltaOffer,
  type FallbackActionContext,
  type QuickRebootTarget,
} from "@/components/flasher/flasherFallbackActions";
import { getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import type {
  BuildFlavor,
  CdnFileEntry,
  DeviceReleaseBundle,
  FlashMode,
  FlashStep,
  LocalPackageSelection,
  LogEntry,
  OtaReleaseEntry,
  PreFlightRecoveryAction,
} from "@/lib/flasher/types";

const RELEASE: OtaReleaseEntry = {
  datetime: 1700000000,
  filename: "axion-gms-full.zip",
  id: "rel-1",
  romtype: "OFFICIAL",
  size: 2048,
  url: "https://example.com/axion-gms-full.zip",
  version: "2.0",
  delta_id: "delta-1",
};
const EMPTY_URL_RELEASE: OtaReleaseEntry = {
  ...RELEASE,
  id: "rel-empty",
  url: "   ",
};
const DELTA_STEP: FlashStep = {
  id: "sideload-ota",
  type: "adb-sideload",
  title: "Sideload Delta OTA",
  detail: "Apply delta package",
  artifactMd5: "step-md5-99",
};
const OFFER: DeltaOffer = {
  step: DELTA_STEP,
  reason: "Delta mismatch",
};

const makeCdnFile = (
  name: string,
  type: CdnFileEntry["type"],
  flavor?: BuildFlavor
): CdnFileEntry => ({
  name,
  size: 1024,
  checksum: "abc",
  downloads: 1,
  date: "2026-01-01",
  url: `/${name}`,
  absoluteUrl: `https://example.com/${name}`,
  type,
  flavor,
});

const makeLocalPkg = (
  name: string,
  type: LocalPackageSelection["type"]
): LocalPackageSelection => ({
  file: new File(["data"], `${name}.zip`),
  type,
});

const makeBundle = (
  overrides: Partial<DeviceReleaseBundle> = {}
): DeviceReleaseBundle => ({
  device: {
    codename: "lynx",
    name: "Pixel 7a",
    brand: "Google",
    status: "official",
    maintainer_ids: [],
  },
  profile: getDeviceFlashProfile("lynx"),
  gmsReleases: [],
  vanillaReleases: [],
  cdnFiles: [],
  cdnSnapshots: [],
  cdnDeltaPackages: [],
  cdnFirmwarePackages: [],
  cdnFastbootPackages: [],
  cdnPartitionImages: {},
  cdnError: null,
  ...overrides,
});

interface HarnessOpts {
  mode?: FlashMode;
  flavor?: BuildFlavor;
  activeBundle?: DeviceReleaseBundle | null;
  activeCdnFile?: CdnFileEntry | null;
  effectiveRelease?: OtaReleaseEntry | null;
  localPackages?: LocalPackageSelection[];
  deltaOffer?: DeltaOffer | null;
  alive?: boolean;
  running?: boolean;
}

interface HarnessLogEntry {
  level: LogEntry["level"];
  message: string;
}

interface HarnessState {
  mode: FlashMode;
  flavor: BuildFlavor;
  preferDelta: boolean;
  preferDeltaCalls: number;
  selectedCdnFile: CdnFileEntry | null;
  failedDeltaIds: ReadonlySet<string>;
  localPackages: LocalPackageSelection[];
  clearedOffer: number;
  cancelCount: number;
  reboots: QuickRebootTarget[];
  logs: HarnessLogEntry[];
}

function createCatalogStub(
  s: HarnessState,
  opts: HarnessOpts
): FallbackActionContext["catalog"] {
  return {
    mode: s.mode,
    flavor: s.flavor,
    activeBundle: opts.activeBundle ?? null,
    activeCdnFile: opts.activeCdnFile ?? null,
    effectiveRelease: opts.effectiveRelease ?? null,
    setFlavor: (next) => {
      s.flavor = next;
    },
    setFailedDeltaIds: (next) => {
      s.failedDeltaIds = typeof next === "function" ? next(s.failedDeltaIds) : next;
    },
    setPreferDelta: (next) => {
      s.preferDeltaCalls += 1;
      s.preferDelta = typeof next === "function" ? next(s.preferDelta) : next;
    },
    setSelectedCdnFile: (next) => {
      s.selectedCdnFile = typeof next === "function" ? next(s.selectedCdnFile) : next;
    },
    setMode: (next) => {
      s.mode = typeof next === "function" ? next(s.mode) : next;
    },
    setLocalPackages: (next) => {
      s.localPackages = typeof next === "function" ? next(s.localPackages) : next;
    },
  };
}

function createHarness(opts: HarnessOpts = {}) {
  const s: HarnessState = {
    mode: opts.mode ?? "ota-update",
    flavor: opts.flavor ?? "GMS",
    preferDelta: true,
    preferDeltaCalls: 0,
    selectedCdnFile: null,
    failedDeltaIds: new Set(),
    localPackages: opts.localPackages ?? [],
    clearedOffer: 0,
    cancelCount: 0,
    reboots: [],
    logs: [],
  };
  const ctx: FallbackActionContext = {
    alive: () => opts.alive ?? true,
    isRunning: () => opts.running ?? false,
    deltaOffer: opts.deltaOffer ?? null,
    clearDeltaOffer: () => {
      s.clearedOffer += 1;
    },
    log: (level, message) => {
      s.logs.push({ level, message });
    },
    onCancelSnapshot: () => {
      s.cancelCount += 1;
    },
    onReboot: (target) => {
      s.reboots.push(target);
    },
    catalog: createCatalogStub(s, opts),
  };
  return { ctx, read: () => s };
}

describe("applyDeltaFallback", () => {
  it("records offer.step.artifactMd5 instead of effectiveRelease.delta_id", () => {
    const h = createHarness({ mode: "ota-update", effectiveRelease: RELEASE, deltaOffer: OFFER });
    applyDeltaFallback(h.ctx);
    const s = h.read();
    assert.equal(s.clearedOffer, 1);
    assert.equal(s.preferDelta, false);
    assert.equal(s.failedDeltaIds.has("step-md5-99"), true);
    assert.equal(s.failedDeltaIds.has("delta-1"), false);
  });

  it("does not corrupt failedDeltaIds in ota-update when deltaOffer is null", () => {
    const h = createHarness({ mode: "ota-update", effectiveRelease: RELEASE, deltaOffer: null });
    applyDeltaFallback(h.ctx);
    const s = h.read();
    assert.equal(s.preferDelta, false);
    assert.equal(s.failedDeltaIds.size, 0);
  });

  it("returns early when running or not alive", () => {
    const cases = [
      { alive: true, running: true },
      { alive: false, running: false },
    ];
    for (const opts of cases) {
      const h = createHarness({
        ...opts,
        effectiveRelease: RELEASE,
        deltaOffer: OFFER,
      });
      applyDeltaFallback(h.ctx);
      assert.equal(h.read().clearedOffer, 0);
      assert.equal(h.read().preferDeltaCalls, 0);
      assert.equal(h.read().failedDeltaIds.size, 0);
    }
  });

  it("preserves non-delta local partition files while filtering delta packages", () => {
    const boot = makeLocalPkg("boot", "partition-image");
    const delta = makeLocalPkg("d1", "delta-ota");
    const devDelta = makeLocalPkg("d2", "dev-delta-ota");
    const h = createHarness({
      mode: "local-package",
      flavor: "GMS",
      localPackages: [boot, delta, devDelta],
      activeBundle: makeBundle({ gmsReleases: [RELEASE] }),
      effectiveRelease: RELEASE,
    });
    applyDeltaFallback(h.ctx);
    assert.equal(h.read().mode, "ota-update");
    assert.deepEqual(h.read().localPackages, [boot]);
  });

  it("filters incompatible local deltas even when no matching official release exists", () => {
    const boot = makeLocalPkg("boot", "partition-image");
    const delta = makeLocalPkg("d1", "delta-ota");
    const h = createHarness({
      mode: "local-package",
      flavor: "VANILLA",
      localPackages: [boot, delta],
      activeBundle: makeBundle({
        gmsReleases: [RELEASE],
        vanillaReleases: [EMPTY_URL_RELEASE],
      }),
    });
    applyDeltaFallback(h.ctx);
    assert.equal(h.read().mode, "local-package");
    assert.deepEqual(h.read().localPackages, [boot]);
    assert.equal(h.read().logs[0]?.level, "warn");
  });

  it("prefers exact activeCdnFile flavor snapshot over earlier untagged or GMS snapshots", () => {
    const untagged = makeCdnFile("axion-untagged.zip", "full-ota");
    const gms = makeCdnFile("axion-gms.zip", "full-ota", "GMS");
    const vanilla = makeCdnFile("axion-vanilla.zip", "full-ota", "VANILLA");
    const activeDelta = makeCdnFile("delta-vanilla.zip", "delta-ota", "VANILLA");
    const h = createHarness({
      mode: "cdn-snapshot",
      flavor: "GMS",
      activeCdnFile: activeDelta,
      activeBundle: makeBundle({ cdnSnapshots: [untagged, gms, vanilla] }),
    });
    applyDeltaFallback(h.ctx);
    assert.deepEqual(h.read().selectedCdnFile, vanilla);
    assert.equal(h.read().preferDelta, false);
  });

  it("falls back to matching activeCdnFile flavor official release and updates flavor", () => {
    const activeDelta = makeCdnFile("delta-vanilla.zip", "delta-ota", "VANILLA");
    const bundle = makeBundle({
      cdnSnapshots: [makeCdnFile("gms.zip", "full-ota", "GMS")],
      vanillaReleases: [RELEASE],
    });
    const h = createHarness({
      mode: "cdn-snapshot",
      flavor: "GMS",
      activeCdnFile: activeDelta,
      activeBundle: bundle,
    });
    applyDeltaFallback(h.ctx);
    assert.equal(h.read().flavor, "VANILLA");
    assert.equal(h.read().mode, "ota-update");
    assert.equal(h.read().selectedCdnFile, null);
  });

  it("stays in cdn-snapshot with warning when no matching snapshot or valid release exists", () => {
    const bundle = makeBundle({
      cdnSnapshots: [makeCdnFile("gms.zip", "full-ota", "GMS")],
      vanillaReleases: [EMPTY_URL_RELEASE],
    });
    const h = createHarness({ mode: "cdn-snapshot", flavor: "VANILLA", activeBundle: bundle });
    applyDeltaFallback(h.ctx);
    assert.equal(h.read().mode, "cdn-snapshot");
    assert.equal(h.read().logs[0]?.level, "warn");
  });

  it("logs info without mutating preferDelta in clean mode", () => {
    const h = createHarness({ mode: "clean" });
    applyDeltaFallback(h.ctx);
    assert.equal(h.read().preferDeltaCalls, 0);
    assert.equal(h.read().logs[0]?.level, "info");
  });
});

describe("dispatchRecoveryAction", () => {
  const actions: PreFlightRecoveryAction[] = [
    "cancel-snapshot",
    "reboot-bootloader",
    "reboot-recovery",
    "reboot-sideload",
    "fallback-full-ota",
  ];

  it("routes all five recovery actions when alive and idle", () => {
    const h = createHarness({ alive: true, running: false });
    let fallbacks = 0;
    for (const action of actions) {
      dispatchRecoveryAction(h.ctx, action, () => {
        fallbacks += 1;
      });
    }
    assert.equal(h.read().cancelCount, 1);
    assert.deepEqual(h.read().reboots, ["bootloader", "recovery", "sideload"]);
    assert.equal(fallbacks, 1);
  });

  it("ignores all recovery actions when running or not alive", () => {
    const cases = [
      { alive: true, running: true },
      { alive: false, running: false },
    ];
    for (const opts of cases) {
      const h = createHarness(opts);
      let fallbacks = 0;
      for (const action of actions) {
        dispatchRecoveryAction(h.ctx, action, () => {
          fallbacks += 1;
        });
      }
      assert.equal(h.read().cancelCount, 0);
      assert.deepEqual(h.read().reboots, []);
      assert.equal(fallbacks, 0);
    }
  });
});
