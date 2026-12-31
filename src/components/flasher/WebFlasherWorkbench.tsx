// SPDX-License-Identifier: Apache-2.0
"use client";

import Link from "next/link";
import { AlertCircle } from "lucide-react";
import { ConfirmActionDialog } from "@/components/flasher/ConfirmActionDialog";
import { DeviceInspectorSidebar } from "@/components/flasher/DeviceInspectorSidebar";
import {
  ModeAndReleasePanel, type ModeAndReleasePanelProps,
} from "@/components/flasher/ModeAndReleasePanel";
import {
  PlanAndExecutionPanel, type PlanAndExecutionPanelProps,
} from "@/components/flasher/PlanAndExecutionPanel";
import { M3E_PILL_TONAL_CLASS } from "@/components/flasher/m3eButtonGroup";
import {
  buildConfirmDialogProps, EMPTY_STEP_ERRORS, EMPTY_STEP_STATUSES,
  RECOVERY_TO_REBOOT, useWorkbenchState,
} from "@/components/flasher/useWorkbenchController";
import type { OfficialDeviceSummary, PreFlightRecoveryAction } from "@/lib/flasher/types";

export interface WebFlasherWorkbenchProps {
  initialDevices: OfficialDeviceSummary[];
  initialDeviceImages?: Record<string, string>;
}

const DEFAULT_WEBUSB_REASON = "Use Chrome, Edge, or Brave over HTTPS to flash over USB.";
const NOTICE_LINK_CLASS =
  "underline underline-offset-2 text-white hover:text-[var(--color-flasher-primary)] " +
  "rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";

function WebUsbNoticeBanner({ reason }: { reason: string | null }) {
  const detail = reason?.trim() || DEFAULT_WEBUSB_REASON;
  return (
    <div
      role="alert"
      className="rounded-2xl bg-amber-500/[0.10] px-5 py-4 flex items-start gap-3"
    >
      <AlertCircle className="w-5 h-5 text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-semibold text-white">
          USB flashing requires Chrome, Edge, or Brave
        </p>
        <p className="text-sm text-white/80 leading-relaxed">
          {detail} Download builds from the{" "}
          <Link href="/download" className={NOTICE_LINK_CLASS}>
            Downloads page
          </Link>
          .
        </p>
      </div>
    </div>
  );
}

function CatalogErrorBanner(props: {
  error: string;
  loading: boolean;
  disabled: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className={
        "rounded-2xl bg-red-500/[0.10] px-5 py-4 flex flex-col sm:flex-row " +
        "sm:items-center justify-between gap-3"
      }
    >
      <div className="flex items-start gap-3 min-w-0">
        <AlertCircle className="w-5 h-5 text-red-300 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-semibold text-white">Could not load official devices</p>
          <p className="text-sm text-white/80 leading-relaxed wrap-anywhere">{props.error}</p>
        </div>
      </div>
      <button
        type="button"
        disabled={props.disabled || props.loading}
        onClick={props.onRetry}
        className={`${M3E_PILL_TONAL_CLASS} shrink-0`}
      >
        Try again
      </button>
    </div>
  );
}

function useWorkbenchPanels(initialDevices: OfficialDeviceSummary[]) {
  const state = useWorkbenchState(initialDevices);
  const {
    catalog, execution, activeLive, isConnected, activeDevice, activeBundle,
    profile, plan, run, rebootConfirm,
  } = state;

  const wrap = <T extends unknown[]>(update: (...args: T) => void) => (...args: T) => {
    update(...args);
    execution.resetStepState();
  };

  const modeProps: ModeAndReleasePanelProps = {
    mode: catalog.mode,
    onModeChange: wrap(catalog.setMode),
    selectedDevice: activeDevice,
    profile,
    liveDevice: activeLive,
    bundle: isConnected ? activeBundle : null,
    bundleLoading: isConnected && state.bundleLoading,
    flavor: catalog.flavor,
    onFlavorChange: wrap(catalog.setFlavor),
    selectedRelease: activeBundle ? catalog.effectiveRelease : null,
    onSelectRelease: wrap(catalog.setSelectedRelease),
    customReleaseOverride: catalog.customReleaseOverride,
    onCustomReleaseChange: wrap(catalog.setCustomReleaseOverride),
    preferDelta: catalog.preferDelta,
    onPreferDeltaChange: wrap(catalog.setPreferDelta),
    includeFirmwareOta: catalog.includeFirmwareOta,
    onIncludeFirmwareOtaChange: wrap(catalog.setIncludeFirmwareOta),
    wipeSuper: catalog.wipeSuper,
    onWipeSuperChange: wrap(catalog.setWipeSuper),
    slotOverride: catalog.slotOverride,
    onSlotOverrideChange: wrap(catalog.setSlotOverride),
    selectedCdnFile: activeBundle ? catalog.activeCdnFile : null,
    onSelectCdnFile: wrap(catalog.setSelectedCdnFile),
    localPackages: catalog.localPackages,
    onLocalPackagesChange: wrap(catalog.setLocalPackages),
    failedDeltaIds: catalog.failedDeltaIds,
    onRefreshBundle: wrap(catalog.refreshBundle),
    disabled: execution.isRunning || !isConnected,
    hasConnectedDevice: isConnected,
    webUsbSupported: execution.webUsbSupported,
  };

  const applyRecovery = (action: PreFlightRecoveryAction) => {
    const target = RECOVERY_TO_REBOOT[action];
    if (target) {
      rebootConfirm.requestReboot(target);
      return;
    }
    execution.handleApplyRecoveryAction(action);
  };

  const planProps: PlanAndExecutionPanelProps = {
    plan,
    stepStatuses: state.showSteps ? execution.stepStatuses : EMPTY_STEP_STATUSES,
    stepErrors: state.showSteps ? execution.stepErrors : EMPTY_STEP_ERRORS,
    isRunning: execution.isRunning,
    isConnecting: execution.isConnecting,
    liveDevice: activeLive,
    profile,
    waitingPrompt: execution.waitingPrompt,
    progress: execution.progress,
    logs: state.logs,
    webUsbSupported: execution.webUsbSupported,
    hasConnectedDevice: isConnected,
    deltaFallbackOffer: state.showSteps ? execution.deltaFallbackOffer : null,
    onStartFlash: () => {
      rebootConfirm.cancelReboot();
      run.startFlash();
    },
    onCancelFlash: execution.handleCancelFlash,
    onContinueCheckpoint: execution.handleContinueCheckpoint,
    onConnectUsb: () => {
      void execution.handleConnectUsb();
    },
    onRequestReboot: rebootConfirm.requestReboot,
    onClearLogs: state.clearLogs,
    onApplyRecoveryAction: applyRecovery,
    onAcceptDeltaFallback: execution.handleAcceptDeltaFallback,
  };

  const dialogProps = buildConfirmDialogProps(plan, state.confirmDevice, run, rebootConfirm);
  return { state, modeProps, planProps, dialogProps };
}

export function WebFlasherWorkbench(props: WebFlasherWorkbenchProps) {
  const { state, modeProps, planProps, dialogProps } = useWorkbenchPanels(props.initialDevices);
  const { catalog, execution, activeLive, connectedDevice, mismatchedDevice, profile } = state;
  return (
    <div className="space-y-6">
      <header className="min-w-0">
        <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-white">Web Installer</h1>
      </header>
      {!execution.webUsbSupported ? <WebUsbNoticeBanner reason={execution.webUsbReason} /> : null}
      {catalog.devicesError ? (
        <CatalogErrorBanner
          error={catalog.devicesError}
          loading={catalog.devicesLoading}
          disabled={execution.isRunning}
          onRetry={() => {
            void catalog.loadCatalog();
          }}
        />
      ) : null}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-8 space-y-6 min-w-0">
          <ModeAndReleasePanel {...modeProps} />
          <PlanAndExecutionPanel {...planProps} />
        </div>
        <div className="order-first lg:order-last lg:col-span-4 lg:self-stretch min-w-0">
          <DeviceInspectorSidebar
            liveDevice={activeLive}
            profile={profile}
            selectedDevice={connectedDevice ?? catalog.requestedDevice ?? catalog.selectedDevice}
            devices={catalog.devices}
            deviceImages={props.initialDeviceImages}
            isConnecting={execution.isConnecting}
            isRunning={execution.isRunning}
            webUsbSupported={execution.webUsbSupported}
            awaitingAdbAuth={execution.awaitingAdbAuth}
            connectError={execution.connectError}
            mismatchedDevice={mismatchedDevice}
            onConnectUsb={() => {
              void execution.handleConnectUsb();
            }}
            onCancelSnapshot={() => {
              void execution.handleCancelSnapshot();
            }}
          />
        </div>
      </div>
      <ConfirmActionDialog {...dialogProps} />
    </div>
  );
}

export default WebFlasherWorkbench;
