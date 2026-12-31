// SPDX-License-Identifier: Apache-2.0
"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useSearchParams } from "next/navigation";
import {
  fetchDeviceReleaseBundle, fetchOfficialDevices, isAbortError,
} from "@/lib/flasher/catalog";
import type {
  BuildFlavor, CdnFileEntry, DeviceReleaseBundle, FlashMode, LocalPackageSelection,
  LogEntry, OfficialDeviceSummary, OtaReleaseEntry, SlotFlashPolicy,
} from "@/lib/flasher/types";
import {
  buildBundleKey, buildErrorReleaseBundle, buildFallbackLocalDevice, findDevice,
  parseDeviceParam, readCatalogQuery, resolveActiveCdnFile, resolveActiveRelease,
  resolveAvailableFlavor, resolveCatalogDevice, resolveUsbSelection, toErrorMessage,
  type FlasherCatalogQuery,
} from "./flasherCatalogHelpers";

export { buildFallbackLocalDevice, type FlasherCatalogQuery };

export interface UseFlasherCatalogOptions {
  initialDevices: OfficialDeviceSummary[];
  mountedRef: RefObject<boolean>;
  isRunningRef: RefObject<boolean>;
  initialQuery?: FlasherCatalogQuery;
  appendLog: (level: LogEntry["level"], message: string) => void;
}
export interface UseFlasherCatalogResult {
  devices: OfficialDeviceSummary[];
  devicesLoading: boolean;
  devicesError: string | null;
  loadCatalog: () => Promise<void>;
  requestedDevice: OfficialDeviceSummary | null;
  selectedDevice: OfficialDeviceSummary | null;
  selectDevice: (codename: string) => boolean;
  autoSelectUsbDevice: (codename: string, fallbackProduct?: string) => void;
  mode: FlashMode;
  setMode: Dispatch<SetStateAction<FlashMode>>;
  flavor: BuildFlavor;
  setFlavor: Dispatch<SetStateAction<BuildFlavor>>;
  preferDelta: boolean;
  setPreferDelta: Dispatch<SetStateAction<boolean>>;
  localPackages: LocalPackageSelection[];
  setLocalPackages: Dispatch<SetStateAction<LocalPackageSelection[]>>;
  setSelectedRelease: Dispatch<SetStateAction<OtaReleaseEntry | null>>;
  customReleaseOverride: OtaReleaseEntry | null;
  setCustomReleaseOverride: Dispatch<SetStateAction<OtaReleaseEntry | null>>;
  includeFirmwareOta: boolean;
  setIncludeFirmwareOta: Dispatch<SetStateAction<boolean>>;
  wipeSuper: boolean;
  setWipeSuper: Dispatch<SetStateAction<boolean>>;
  slotOverride: SlotFlashPolicy | "auto";
  setSlotOverride: Dispatch<SetStateAction<SlotFlashPolicy | "auto">>;
  setSelectedCdnFile: Dispatch<SetStateAction<CdnFileEntry | null>>;
  failedDeltaIds: ReadonlySet<string>;
  setFailedDeltaIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  activeBundle: DeviceReleaseBundle | null;
  bundleLoading: boolean;
  refreshBundle: () => void;
  isBundleBlocked: boolean;
  effectiveRelease: OtaReleaseEntry | null;
  activeCdnFile: CdnFileEntry | null;
}
interface KeyedBundleState {
  key: string;
  bundle: DeviceReleaseBundle;
}
type DeviceListState = {
  devices: OfficialDeviceSummary[];
  devicesLoading: boolean;
  devicesError: string | null;
};
function useLatestRef<T>(value: T): RefObject<T> {
  const ref = useRef<T>(value);
  useEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}
function useQueryParamEffect<T>(
  queryValue: T | null, isRunningRef: RefObject<boolean>, onChange: (value: T) => void
): void {
  const lastQueryRef = useRef<T | null>(queryValue);
  const onChangeRef = useLatestRef(onChange);
  useEffect(() => {
    if (queryValue !== lastQueryRef.current) {
      lastQueryRef.current = queryValue;
      if (!isRunningRef.current && queryValue !== null) {
        onChangeRef.current(queryValue);
      }
    }
  }, [isRunningRef, onChangeRef, queryValue]);
}
interface CatalogFetchOptions {
  reqRef: RefObject<AbortController | null>;
  aliveRef: RefObject<boolean>;
  mountedRef: RefObject<boolean>;
  runningRef: RefObject<boolean>;
  setState: Dispatch<SetStateAction<DeviceListState>>;
}
function startCatalogFetch(options: CatalogFetchOptions) {
  const { reqRef, aliveRef, mountedRef, runningRef, setState } = options;
  if (runningRef.current) {
    return null;
  }
  reqRef.current?.abort();
  const ctrl = new AbortController();
  reqRef.current = ctrl;
  const active = () => aliveRef.current && mountedRef.current &&
    !ctrl.signal.aborted && reqRef.current === ctrl;
  const done = fetchOfficialDevices(ctrl.signal).then((loaded) => {
    if (active() && !runningRef.current) {
      setState({ devices: loaded, devicesLoading: false, devicesError: null });
    }
  }, (err: unknown) => {
    if (active() && !isAbortError(err)) {
      const devicesError = toErrorMessage(err, "Failed to load official device catalog.");
      setState((prev) => ({ ...prev, devicesLoading: false, devicesError }));
    }
  }).finally(() => {
    if (reqRef.current !== ctrl) {
      return;
    }
    reqRef.current = null;
    if (aliveRef.current && mountedRef.current) {
      setState((prev) => (prev.devicesLoading ? { ...prev, devicesLoading: false } : prev));
    }
  });
  return { ctrl, done };
}
interface OfficialCatalogOptions {
  initial: OfficialDeviceSummary[];
  mountedRef: RefObject<boolean>;
  runningRef: RefObject<boolean>;
}
function useOfficialCatalog(options: OfficialCatalogOptions) {
  const { initial, mountedRef, runningRef } = options;
  const [state, setState] = useState<DeviceListState>(() => ({
    devices: initial,
    devicesLoading: initial.length === 0,
    devicesError: null,
  }));
  const initialRef = useLatestRef(initial);
  const reqRef = useRef<AbortController | null>(null);
  const aliveRef = useRef(true);
  const hasInitial = initial.length > 0;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      reqRef.current?.abort();
      reqRef.current = null;
    };
  }, []);
  const loadCatalog = useCallback(async () => {
    if (runningRef.current) {
      return;
    }
    setState((prev) => ({ ...prev, devicesLoading: true, devicesError: null }));
    await startCatalogFetch({ reqRef, aliveRef, mountedRef, runningRef, setState })?.done;
  }, [mountedRef, runningRef]);
  useEffect(() => {
    if (hasInitial) {
      setState((prev) => (prev.devices.length === 0
        ? { devices: initialRef.current, devicesLoading: false, devicesError: null } : prev));
      return;
    }
    if (runningRef.current) {
      setState((prev) => (prev.devicesLoading ? { ...prev, devicesLoading: false } : prev));
      return;
    }
    setState((prev) => ({ ...prev, devicesLoading: true, devicesError: null }));
    const req = startCatalogFetch({ reqRef, aliveRef, mountedRef, runningRef, setState });
    return () => req?.ctrl.abort();
  }, [hasInitial, initialRef, mountedRef, runningRef]);
  return { ...state, loadCatalog };
}
function useDeviceBundle(
  device: OfficialDeviceSummary | null, reloadToken: number, mountedRef: RefObject<boolean>,
  appendLog: (level: LogEntry["level"], message: string) => void,
  setFlavor: Dispatch<SetStateAction<BuildFlavor>>
) {
  const [resolved, setResolved] = useState<KeyedBundleState | null>(null);
  const bundleKey = buildBundleKey(device, reloadToken);
  const devRef = useLatestRef(device);
  const logRef = useLatestRef(appendLog);
  useEffect(() => {
    const current = devRef.current;
    if (bundleKey && current) {
      const ctrl = new AbortController();
      const active = () => mountedRef.current && !ctrl.signal.aborted;
      void fetchDeviceReleaseBundle(current, ctrl.signal).then((loaded) => {
        if (active()) {
          setResolved({ key: bundleKey, bundle: loaded });
          setFlavor((flavor) => resolveAvailableFlavor(flavor, loaded));
        }
      }, (err: unknown) => {
        if (active() && !isAbortError(err)) {
          const msg = toErrorMessage(err, "Failed to load device release metadata.");
          setResolved({ key: bundleKey, bundle: buildErrorReleaseBundle(current, msg) });
          logRef.current("error", msg);
        }
      });
      return () => ctrl.abort();
    }
  }, [bundleKey, devRef, logRef, mountedRef, setFlavor]);
  const activeBundle = bundleKey !== null && resolved?.key === bundleKey ? resolved.bundle : null;
  return [activeBundle, bundleKey !== null && activeBundle === null] as const;
}
function useFlashControls(
  initMode: FlashMode | null, initFlavor: BuildFlavor | null, isRunningRef: RefObject<boolean>
) {
  const [mode, setMode] = useState<FlashMode>(initMode ?? "clean");
  const [flavor, setFlavor] = useState<BuildFlavor>(initFlavor ?? "GMS");
  const [preferDelta, setPreferDelta] = useState(true);
  const [localPackages, setLocalPackages] = useState<LocalPackageSelection[]>([]);
  useQueryParamEffect(initMode, isRunningRef, setMode);
  useQueryParamEffect(initFlavor, isRunningRef, setFlavor);
  return {
    mode, setMode, flavor, setFlavor, preferDelta, setPreferDelta, localPackages, setLocalPackages,
  };
}
function useDeviceScopedSelection() {
  const [selectedRelease, setSelectedRelease] = useState<OtaReleaseEntry | null>(null);
  const [customReleaseOverride, setCustomReleaseOverride] = useState<OtaReleaseEntry | null>(null);
  const [includeFirmwareOta, setIncludeFirmwareOta] = useState(false);
  const [wipeSuper, setWipeSuper] = useState(false);
  const [slotOverride, setSlotOverride] = useState<SlotFlashPolicy | "auto">("auto");
  const [selectedCdnFile, setSelectedCdnFile] = useState<CdnFileEntry | null>(null);
  const [failedDeltaIds, setFailedDeltaIds] = useState<ReadonlySet<string>>(() => new Set());
  const resetDeviceScopedState = useCallback(() => {
    setSelectedRelease(null);
    setCustomReleaseOverride(null);
    setSelectedCdnFile(null);
    setWipeSuper(false);
    setSlotOverride("auto");
    setIncludeFirmwareOta(false);
    setFailedDeltaIds(new Set());
  }, []);
  return { selectedRelease, selectedCdnFile, resetDeviceScopedState, setSelectedRelease,
    customReleaseOverride, setCustomReleaseOverride, includeFirmwareOta, setIncludeFirmwareOta,
    wipeSuper, setWipeSuper, slotOverride, setSlotOverride, setSelectedCdnFile,
    failedDeltaIds, setFailedDeltaIds };
}
function useDeviceSelection(
  initial: OfficialDeviceSummary[], devices: OfficialDeviceSummary[],
  deviceParam: string | null, isRunningRef: RefObject<boolean>, reset: () => void
) {
  const [selected, setSelected] = useState<string | null>(
    () => findDevice(initial, deviceParam)?.codename ?? deviceParam);
  const [fallback, setFallback] = useState<string | null>(null);
  const selectedRef = useLatestRef(selected);
  const fallbackRef = useLatestRef(fallback);
  const requestedDevice = findDevice(devices, deviceParam);
  const applyCodename = useCallback((next: string | null, fb: string | null = null): boolean => {
    const prevSel = selectedRef.current;
    const prevFb = fallbackRef.current;
    const prevHit = resolveCatalogDevice(devices, prevSel, prevFb);
    const nextHit = resolveCatalogDevice(devices, next, fb);
    const sameRaw = (prevSel?.toLowerCase() ?? null) === (next?.toLowerCase() ?? null);
    const sameFb = (prevFb?.toLowerCase() ?? null) === (fb?.toLowerCase() ?? null);
    if (sameRaw && sameFb) {
      return false;
    }
    selectedRef.current = next;
    fallbackRef.current = fb;
    setSelected(next);
    setFallback(fb);
    if (prevHit !== null && nextHit !== null &&
      prevHit.codename.toLowerCase() === nextHit.codename.toLowerCase()) {
      return false;
    }
    reset();
    return true;
  }, [devices, fallbackRef, reset, selectedRef]);
  const selectDevice = useCallback((codename: string): boolean => {
    const normalized = isRunningRef.current ? null : parseDeviceParam(codename);
    return normalized ? applyCodename(findDevice(devices, normalized)?.codename ?? normalized)
      : false;
  }, [applyCodename, devices, isRunningRef]);
  const autoSelectUsbDevice = useCallback((codename: string, fallbackProduct?: string) => {
    const resolved = isRunningRef.current ? null
      : resolveUsbSelection(devices, deviceParam, requestedDevice, codename, fallbackProduct);
    if (resolved !== null) {
      applyCodename(resolved[0], resolved[1]);
    }
  }, [applyCodename, deviceParam, devices, isRunningRef, requestedDevice]);
  useQueryParamEffect(deviceParam, isRunningRef, selectDevice);
  return { requestedDevice, selectDevice, autoSelectUsbDevice,
    selectedDevice: resolveCatalogDevice(devices, selected, fallback) };
}
export function useFlasherCatalog({
  initialDevices, mountedRef, isRunningRef, appendLog, initialQuery,
}: UseFlasherCatalogOptions): UseFlasherCatalogResult {
  const query = readCatalogQuery(useSearchParams(), initialQuery);
  const catalog = useOfficialCatalog({
    initial: initialDevices,
    mountedRef,
    runningRef: isRunningRef,
  });
  const [reloadToken, setReloadToken] = useState(0);
  const controls = useFlashControls(query.mode, query.flavor, isRunningRef);
  const { selectedRelease, selectedCdnFile, resetDeviceScopedState, ...selectionState } =
    useDeviceScopedSelection();
  const handleDeviceReset = useCallback(() => {
    resetDeviceScopedState();
    setReloadToken((token) => token + 1);
  }, [resetDeviceScopedState]);
  const deviceState = useDeviceSelection(initialDevices, catalog.devices, query.device,
    isRunningRef, handleDeviceReset);
  const [activeBundle, bundleLoading] = useDeviceBundle(deviceState.selectedDevice,
    reloadToken, mountedRef, appendLog, controls.setFlavor);
  const refreshBundle = useCallback(() => {
    if (!isRunningRef.current) {
      setReloadToken((token) => token + 1);
    }
  }, [isRunningRef]);
  return {
    ...catalog, ...deviceState, ...controls, ...selectionState,
    activeBundle, bundleLoading, refreshBundle,
    isBundleBlocked: bundleLoading || (controls.mode !== "local-package" && activeBundle === null),
    effectiveRelease: selectionState.customReleaseOverride ??
      resolveActiveRelease(activeBundle, controls.flavor, selectedRelease),
    activeCdnFile: resolveActiveCdnFile(activeBundle, selectedCdnFile),
  };
}
